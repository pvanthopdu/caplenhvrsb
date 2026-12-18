/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  UserAccount,
  TripRecord,
  ReturnScope,
  OfficeErrorGroup,
  normalizeStatus,
} from '../types';
import { repository } from '../services/repository';
import {
  formatDateTime,
  formatMetric1,
  getStatusInfo,
  getReturnScopeLabel,
  roundMetric1,
  roundOverdueMinutes,
} from '../utils/formatters';
import {
  DEPT_PROCESSING_STATUSES,
  OFFICE_TRACKING_QUEUE_STATUSES,
} from '../utils/systemMetrics';
import {
  Clock,
  CheckCircle2,
  AlertTriangle,
  ShieldCheck,
  FileText,
  Send,
  Lock,
  UploadCloud,
  Ship,
  Printer,
  Eye,
  Download,
  ClipboardCheck,
  X,
  FileDown,
  Loader2,
  RotateCcw,
  CloudRain,
  Sun,
  Calendar,
  MapPin,
  FileWarning,
  Ban,
  ArrowLeft,
  ArrowRight,
  Search,
  UserCheck,
  Wind,
  Waves,
  Compass,
  SlidersHorizontal,
  Pencil,
  Sparkles,
  Check,
  AlertCircle,
  Building2,
  CalendarDays,
  List,
  ChevronRight,
  Zap,
  Tag,
  Settings,
  LayoutGrid,
  User,
  Anchor,
  Users,
  Cloud,
  FileCheck2,
} from 'lucide-react';
import { OfficialFormsModal, OfficialFormTab } from '../components/OfficialFormsModal';
import { SearchableSelect } from '../components/SearchableSelect';
import { DigitalOrderA4 } from '../components/DigitalOrderA4';
import { BpPermitViewerModal } from '../components/bp/BpPermitViewerModal';
import { PaginationBar, usePagination } from '../components/PaginationBar';
import heroSeaportImg from '../assets/images/hero_seaport_panorama_1795076039376.jpg';
import {
  triggerPrintOrder,
  downloadOrderWord,
  downloadOrderPdf,
  resolvePermitArrivalPort,
} from '../utils/exportUtils';
import { dossierArchiveService } from '../services/dossierArchiveService';
import { fileStorageService } from '../services/fileStorageService';
import {
  cacheIssuedPermitLocally,
  downloadResolvedPermitFile,
  publishIssuedPermitToFirestore,
} from '../services/issuedPermitSyncService';

interface InternalWorkflowPageProps {
  currentUser: UserAccount;
  initialTripId?: string;
  onNavigate: (page: string, tripId?: string) => void;
  onLogout?: () => void;
}

const DEPT_QUEUE_STATUSES = [
  'DA_CHAP_THUAN',
  'CHO_SO_XU_LY',
  'TAM_DUNG_THOI_TIET',
  'DA_DUYET',
  'DANG_TRINH_OFFICE',
  'OFFICE_TRA_LAI',
  'DA_CAP_PHEP',
  'TAM_GIU_BIEN_PHONG',
];

const DEPT_ACTIONABLE_STATUSES: readonly string[] = DEPT_PROCESSING_STATUSES;

const AUTO_WEATHER_CAPTURE_STATUSES = [
  'DA_CHAP_THUAN',
  'CHO_SO_XU_LY',
  'OFFICE_TRA_LAI',
  'TAM_DUNG_THOI_TIET',
];

function toDatetimeLocalValue(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  const safe = isNaN(d.getTime()) ? new Date() : d;
  const yyyy = safe.getFullYear();
  const mm = String(safe.getMonth() + 1).padStart(2, '0');
  const dd = String(safe.getDate()).padStart(2, '0');
  const hh = String(safe.getHours()).padStart(2, '0');
  const mi = String(safe.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}`;
}

export const InternalWorkflowPage: React.FC<InternalWorkflowPageProps> = ({
  currentUser,
  initialTripId,
  onNavigate,
}) => {
  const [, setRepoTick] = useState(0);
  const [nowTick, setNowTick] = useState<Date>(() => new Date());

  useEffect(() => {
    const unsub = repository.subscribe(() => setRepoTick((t) => t + 1));
    const timer = window.setInterval(() => setNowTick(new Date()), 15000);
    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, []);

  const trips = repository.getTrips();
  const weather = repository.getWeather();
  const adminConfig = repository.getAdminConfig();
  const deptLimit = adminConfig.deptProcessingSlaMinutes || 60;

  const queueTrips = useMemo(
    () =>
      trips.filter(
        (t) =>
          DEPT_QUEUE_STATUSES.includes(normalizeStatus(t.status)) ||
          t.id === initialTripId
      ),
    [trips, initialTripId]
  );

  const prioritizedQueue = useMemo(() => {
    return queueTrips
      .map((t) => {
        const st = normalizeStatus(t.status);
        const clock = repository.computeDeptClockMinutes(t, nowTick);
        const remainingMinutes = roundMetric1(deptLimit - clock.netMinutes);
        const isActionable = DEPT_ACTIONABLE_STATUSES.includes(st);
        const isOverdue =
          st === 'TAM_GIU_BIEN_PHONG' ||
          (isActionable && st !== 'TAM_DUNG_THOI_TIET' && clock.isRed);
        const isUrgentNearExpiry =
          !isOverdue &&
          isActionable &&
          st !== 'TAM_DUNG_THOI_TIET' &&
          (clock.isAmber || st === 'OFFICE_TRA_LAI');

        let urgencyTier = 4;
        if (isOverdue) urgencyTier = 0;
        else if (isUrgentNearExpiry) urgencyTier = 1;
        else if (['CHO_SO_XU_LY', 'DA_CHAP_THUAN', 'DA_DUYET', 'DANG_TRINH_OFFICE'].includes(st)) {
          urgencyTier = 2;
        } else if (st === 'TAM_DUNG_THOI_TIET') urgencyTier = 3;

        return {
          trip: t,
          st,
          clock,
          remainingMinutes,
          isActionable,
          isOverdue,
          isUrgentNearExpiry,
          urgencyTier,
        };
      })
      .sort((a, b) => {
        if (a.urgencyTier !== b.urgencyTier) return a.urgencyTier - b.urgencyTier;
        if (a.urgencyTier <= 2 && a.remainingMinutes !== b.remainingMinutes) {
          return a.remainingMinutes - b.remainingMinutes;
        }
        return (a.trip.scheduledDepartureTime || '').localeCompare(
          b.trip.scheduledDepartureTime || ''
        );
      });
  }, [queueTrips, nowTick, deptLimit]);

  const [viewMode, setViewMode] = useState<'LIST' | 'DETAIL'>(
    initialTripId ? 'DETAIL' : 'LIST'
  );
  const [listFilterTab, setListFilterTab] = useState<'ACTIONABLE' | 'ALL'>('ACTIONABLE');
  const [listSearch, setListSearch] = useState<string>('');

  const [selectedTripId, setSelectedTripId] = useState<string>(
    initialTripId || prioritizedQueue[0]?.trip.id || trips[0]?.id || ''
  );

  useEffect(() => {
    if (initialTripId) {
      setSelectedTripId(initialTripId);
      setViewMode('DETAIL');
    } else {
      setViewMode('LIST');
      if (!trips.some((t) => t.id === selectedTripId)) {
        setSelectedTripId(prioritizedQueue[0]?.trip.id || trips[0]?.id || '');
      }
    }
  }, [initialTripId, currentUser.id, currentUser.role]);

  const trip = trips.find((t) => t.id === selectedTripId);
  const canonicalStatus = trip ? normalizeStatus(trip.status) : undefined;
  const vessel = trip
    ? repository.getVesselById(trip.vesselId) ||
      repository.getVessels().find((v) => v.regNumber === trip.vesselRegNumber)
    : undefined;

  const isOfficerOrAdmin = currentUser.role === 'OFFICER' || currentUser.role === 'ADMIN';
  const shiftCheck = repository.validateShiftAndPortForAction(currentUser, undefined, nowTick);
  const canEditDept = isOfficerOrAdmin && shiftCheck.allowed;
  const isPermitLocked = Boolean(
    (canonicalStatus &&
      [
        'DA_CAP_PHEP',
        'TAM_GIU_BIEN_PHONG',
        'DA_XUAT_BEN',
        'DA_CAP_BEN',
        'HET_HIEU_LUC',
        'THU_HOI',
      ].includes(canonicalStatus)) ||
      (trip?.issuedAt && (trip?.issuedPdfUrl || trip?.officeSubmissionRecord?.uploadedToSystemAt))
  );
  const canEditPermitDraft = canEditDept && !isPermitLocked;
  const deptClock = trip ? repository.computeDeptClockMinutes(trip, nowTick) : null;

  // Feedback banners
  const [actionSuccessMsg, setActionSuccessMsg] = useState<string | null>(null);
  const [actionErrorMsg, setActionErrorMsg] = useState<string | null>(null);

  // Route suspension modal
  const [showWeatherSuspendModal, setShowWeatherSuspendModal] = useState<boolean>(false);
  const [weatherSuspendReason, setWeatherSuspendReason] = useState<string>(
    'Gió vượt cấp 6 / sóng trên 2.0m — tạm dừng cấp phép toàn tuyến.'
  );

  // Modal Xác định bên sai (Cảng hay Chủ tàu) & Trả hồ sơ không đạt
  const [showReturnFaultModal, setShowReturnFaultModal] = useState<boolean>(false);
  const [faultParty, setFaultParty] = useState<'BQL_CANG' | 'CHU_TAU'>('CHU_TAU');
  const [captainReturnScope, setCaptainReturnScope] = useState<ReturnScope>('bo_sung_chung_tu');
  const [portReturnScope, setPortReturnScope] = useState<ReturnScope>('bql_sai_kiem_tra_ben');
  const [returnFaultReason, setReturnFaultReason] = useState<string>('');

  // Office submission & return
  const [officeDocRef, setOfficeDocRef] = useState<string>('');
  const [showOfficeReturnModal, setShowOfficeReturnModal] = useState<boolean>(false);
  const [officeReturnerRole, setOfficeReturnerRole] = useState<'TRUONG_PHONG' | 'LANH_DAO_SO'>('TRUONG_PHONG');
  const [officeErrorGroup, setOfficeErrorGroup] = useState<OfficeErrorGroup>('loi_xu_ly');
  const [officeReturnReason, setOfficeReturnReason] = useState<string>('');

  // Office signed PDF upload
  const [permitOrderNumber, setPermitOrderNumber] = useState<string>('');
  const [permitIssuedAtLocal, setPermitIssuedAtLocal] = useState<string>(() => toDatetimeLocalValue());
  const [permitSignerName, setPermitSignerName] = useState<string>(
    () => repository.getPermitSignerConfig().name
  );
  const [permitPdfName, setPermitPdfName] = useState<string>('');
  const [permitPdfUrl, setPermitPdfUrl] = useState<string>('');
  const [permitPdfDataUrl, setPermitPdfDataUrl] = useState<string>('');
  const [permitServerPath, setPermitServerPath] = useState<string>('');
  const [pendingPermitFile, setPendingPermitFile] = useState<File | null>(null);
  const [isUploadingPdf, setIsUploadingPdf] = useState<boolean>(false);
  const [autoIncrementPermitNext, setAutoIncrementPermitNext] = useState<boolean>(
    () => repository.getPermitNumberingConfig().autoIncrement
  );
  const [showPermitNumberConfig, setShowPermitNumberConfig] = useState<boolean>(false);
  const [showDraftPermitNumberConfig, setShowDraftPermitNumberConfig] = useState<boolean>(false);
  const [showModalPermitNumberConfig, setShowModalPermitNumberConfig] = useState<boolean>(false);
  const [draftModalNotice, setDraftModalNotice] = useState<string | null>(null);
  const [cfgNextSeq, setCfgNextSeq] = useState<number>(
    () => repository.getPermitNumberingConfig().nextSequence
  );
  const [cfgSeqPadding, setCfgSeqPadding] = useState<number>(
    () => repository.getPermitNumberingConfig().seqPadding
  );
  const [cfgPattern, setCfgPattern] = useState<string>(
    () => repository.getPermitNumberingConfig().pattern
  );

  // Revoke modal
  const [showRevokeModal, setShowRevokeModal] = useState<boolean>(false);
  const [revokeReason, setRevokeReason] = useState<string>('');

  // Official forms, draft A4 & issued permit viewer modals
  const [showOfficialFormsModal, setShowOfficialFormsModal] = useState<boolean>(false);
  const [formsModalDefaultTab, setFormsModalDefaultTab] = useState<OfficialFormTab>('GENERAL');
  const [showDraftOrderModal, setShowDraftOrderModal] = useState<boolean>(false);
  const [showIssuedPermitModal, setShowIssuedPermitModal] = useState<boolean>(false);
  const [isExportingPdf, setIsExportingPdf] = useState<boolean>(false);

  useEffect(() => {
    if (!showDraftOrderModal) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowDraftOrderModal(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [showDraftOrderModal]);

  const filteredListItems = useMemo(() => {
    const q = listSearch.trim().toLowerCase();
    return prioritizedQueue.filter((item) => {
      if (listFilterTab === 'ACTIONABLE' && !item.isActionable) return false;
      if (!q) return true;
      return `${item.trip.tripNumber} ${item.trip.vesselName} ${item.trip.vesselRegNumber} ${item.trip.routeName} ${item.trip.orderNumber || ''} ${item.trip.captainName || ''}`
        .toLowerCase()
        .includes(q);
    });
  }, [prioritizedQueue, listFilterTab, listSearch]);

  const deptIncomingPageSize = Math.max(1, adminConfig.deptIncomingPageSize || 10);
  const listPagination = usePagination(
    filteredListItems,
    `${listFilterTab}|${listSearch.trim().toLowerCase()}`,
    deptIncomingPageSize
  );

  const listSummary = useMemo(() => {
    const actionableCount = prioritizedQueue.filter((i) => i.isActionable).length;
    const urgentCount = prioritizedQueue.filter((i) => i.isActionable && i.urgencyTier <= 1).length;
    const officeCount = prioritizedQueue.filter((i) =>
      OFFICE_TRACKING_QUEUE_STATUSES.includes(i.st)
    ).length;
    return { actionableCount, urgentCount, officeCount, total: prioritizedQueue.length };
  }, [prioritizedQueue]);

  // Tự động ghi nhận kiểm tra thời tiết theo thời gian thực khi Chuyên viên mở hồ sơ xử lý
  useEffect(() => {
    if (viewMode !== 'DETAIL' || !trip || !canEditDept) return;
    const st = normalizeStatus(trip.status);
    if (!trip.weatherCheckRecord && AUTO_WEATHER_CAPTURE_STATUSES.includes(st)) {
      repository.recordDeptWeatherCheck(trip.id, currentUser);
    }
  }, [viewMode, trip?.id, trip?.weatherCheckRecord, canEditDept, currentUser.id]);

  useEffect(() => {
    setActionErrorMsg(null);
    setActionSuccessMsg(null);
    if (!trip) return;

    setOfficeDocRef(trip.officeSubmissionRecord?.officeDocumentRef || '');
    const numberingCfg = repository.getPermitNumberingConfig();
    const nextSuggested =
      trip.orderNumber || repository.getSuggestedNextPermitNumber(trip.departurePortId);
    setPermitOrderNumber(nextSuggested);
    setAutoIncrementPermitNext(numberingCfg.autoIncrement);
    setCfgNextSeq(numberingCfg.nextSequence);
    setCfgSeqPadding(numberingCfg.seqPadding);
    setCfgPattern(numberingCfg.pattern);
    setShowPermitNumberConfig(false);
    setShowDraftPermitNumberConfig(false);
    setShowModalPermitNumberConfig(false);
    setShowIssuedPermitModal(false);
    setPermitIssuedAtLocal(toDatetimeLocalValue(trip.issuedAt));
    const configuredSigner = repository.getPermitSignerConfig().name;
    setPermitSignerName(
      !trip.approvedByName ||
        trip.approvedByName === 'Phạm Minh Đức' ||
        trip.approvedByName === 'Lãnh đạo Sở Xây dựng'
        ? configuredSigner
        : trip.approvedByName
    );
    setPermitPdfName(trip.issuedPdfName || trip.officeSubmissionRecord?.issuedPdfName || '');
    setPermitPdfUrl(trip.issuedPdfUrl || trip.officeSubmissionRecord?.issuedPdfUrl || '');
    setPermitPdfDataUrl('');
    setPermitServerPath(trip.issuedPdfServerPath || '');
    setPendingPermitFile(null);
  }, [selectedTripId]);

  const handleOpenProcessTrip = (targetTrip: TripRecord) => {
    setActionErrorMsg(null);
    setActionSuccessMsg(null);
    setSelectedTripId(targetTrip.id);
    setViewMode('DETAIL');
    const st = normalizeStatus(targetTrip.status);
    if (canEditDept && !targetTrip.weatherCheckRecord && AUTO_WEATHER_CAPTURE_STATUSES.includes(st)) {
      repository.recordDeptWeatherCheck(targetTrip.id, currentUser);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenDocModal = (tab: OfficialFormTab) => {
    setFormsModalDefaultTab(tab);
    setShowOfficialFormsModal(true);
  };

  const handleToggleWeatherSuspension = () => {
    setActionErrorMsg(null);
    if (weather.isRouteSuspended) {
      const res = repository.resumeWeatherSuspension(currentUser);
      if (!res.success) {
        setActionErrorMsg(res.error || 'Không thể mở lại tuyến.');
        return;
      }
      setActionSuccessMsg(`Đã mở lại tuyến Đảo Lớn – Đảo Bé và khôi phục ${res.resumedCount} hồ sơ.`);
    } else {
      setShowWeatherSuspendModal(true);
    }
  };

  const handleConfirmWeatherSuspend = () => {
    const res = repository.suspendWaitingTripsByWeather(
      currentUser,
      weatherSuspendReason.trim() || 'Biển động vượt ngưỡng an toàn'
    );
    setShowWeatherSuspendModal(false);
    if (!res.success) {
      setActionErrorMsg(res.error || 'Không thể tạm dừng toàn tuyến.');
      return;
    }
    setActionSuccessMsg(
      `Đã kích hoạt TẠM DỪNG TOÀN TUYẾN DO THỜI TIẾT (${res.affectedCount} hồ sơ đang chờ Sở được tạm dừng và dừng đếm SLA).`
    );
  };

  // MÀN HÌNH DANH SÁCH HỒ SƠ CẦN SỞ XỬ LÝ (SẮP XẾP ƯU TIÊN GẤP, GẦN HẾT HẠN TRƯỚC)
  if (viewMode === 'LIST') {
    return (
      <div className="w-full mx-auto space-y-5">
        {/* BANNER CHÍNH XANH ĐẠI DƯƠNG — PHÒNG AN TOÀN GIAO THÔNG */}
        <section className="relative overflow-hidden rounded-[24px] bg-gradient-to-r from-[#0044b5] via-[#0766e3] to-[#0058d4] text-white px-5 sm:px-7 py-5 sm:py-6 shadow-[0_14px_34px_-10px_rgba(4,78,200,0.42)]">
          {/* Ảnh nền biển & cảng hòa sắc xanh dịu */}
          <img
            src={heroSeaportImg}
            alt=""
            aria-hidden="true"
            referrerPolicy="no-referrer"
            className="hidden sm:block absolute inset-0 w-full h-full object-cover object-center opacity-20 mix-blend-luminosity pointer-events-none select-none"
          />
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-gradient-to-r from-[#0044b5]/95 via-[#0766e3]/80 to-[#0050c8]/85 pointer-events-none"
          />

          {/* Hình bóng tàu khách & núi đảo biển Quảng Ngãi phía bên phải */}
          <svg
            className="hidden md:block absolute inset-y-0 right-[12%] lg:right-[18%] h-full w-[420px] lg:w-[500px] opacity-30 pointer-events-none select-none"
            viewBox="0 0 520 180"
            preserveAspectRatio="xMidYMax slice"
            aria-hidden="true"
          >
            <path
              d="M0,145 Q95,70 195,112 T395,78 Q460,55 520,96 L520,180 L0,180 Z"
              fill="#93c5fd"
              fillOpacity="0.45"
            />
            <path
              d="M40,162 Q155,105 265,134 T520,115 L520,180 L40,180 Z"
              fill="#0a2d73"
              fillOpacity="0.4"
            />
            {/* Hình bóng tàu khách cao tốc chạy trên vịnh */}
            <g fill="#08286b" fillOpacity="0.65">
              <path d="M168,128 L314,128 L334,112 L340,136 L156,136 Z" />
              <rect x="192" y="106" width="98" height="22" rx="3" />
              <rect x="210" y="90" width="62" height="16" rx="2.5" />
              <rect x="234" y="70" width="5" height="20" />
              <rect x="243" y="78" width="12" height="12" rx="1.5" />
            </g>
            {/* Gợn sóng phản chiếu dưới thân tàu */}
            <path
              d="M120,144 C180,138 250,148 345,142 C395,139 435,144 480,141"
              stroke="#dbeafe"
              strokeWidth="2"
              strokeOpacity="0.45"
              fill="none"
            />
            <path
              d="M150,154 C215,150 285,158 375,152"
              stroke="#bfdbfe"
              strokeWidth="1.5"
              strokeOpacity="0.35"
              fill="none"
            />
          </svg>

          <div className="relative z-10 flex flex-col xl:flex-row xl:items-center justify-between gap-4 sm:gap-5">
            {/* Biểu tượng tàu tròn nổi + Tiêu đề & mô tả */}
            <div className="flex items-start sm:items-center gap-4 sm:gap-5 min-w-0 flex-1">
              <div
                aria-hidden="true"
                className="hidden sm:flex w-16 h-16 lg:w-[72px] lg:h-[72px] rounded-full bg-gradient-to-b from-[#2c93ff] via-[#0e6be8] to-[#0044b5] border border-white/30 shadow-[0_8px_22px_rgba(0,25,85,0.42),inset_0_2px_6px_rgba(255,255,255,0.35)] items-center justify-center shrink-0"
              >
                <svg viewBox="0 0 80 80" className="w-11 h-11 lg:w-12 lg:h-12" fill="none">
                  <rect x="35" y="13" width="10" height="7" rx="1.5" fill="white" />
                  <path d="M24 24a4 4 0 0 1 4-4h24a4 4 0 0 1 4 4v11H24V24Z" fill="white" />
                  <rect x="29" y="24" width="22" height="5.5" rx="1.5" fill="#0d6ce6" />
                  <path d="M16 38l24-7 24 7-6.5 16c-5.8 2.8-11.6 3.8-17.5 3.8s-11.7-1-17.5-3.8L16 38Z" fill="white" />
                  <path
                    d="M10 61c7.5-4.5 15-4.5 22.5 0s15 4.5 22.5 0 10.5-3.5 15-1"
                    stroke="white"
                    strokeWidth="4.2"
                    strokeLinecap="round"
                  />
                </svg>
              </div>

              <div className="space-y-1.5 min-w-0 flex-1">
                <h1 className="text-xl sm:text-2xl lg:text-[27px] font-black tracking-tight leading-tight text-white text-balance">
                  Xử lý hồ sơ Sở &amp; Trình ký Office
                </h1>
                <p className="w-full max-w-2xl text-xs sm:text-[13.5px] text-blue-50/95 italic font-medium leading-relaxed">
                  Danh sách hồ sơ cần Phòng An toàn giao thông xử lý, tự động xếp theo thứ tự ưu tiên khẩn cấp, và gần hết hạn SLA trước. Nhấn xử lý để mở chi tiết hồ sơ.
                </p>
              </div>
            </div>

            {/* 2 cụm chỉ số nhanh nổi bật bên phải banner */}
            <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 shrink-0 self-start xl:self-center">
              <span aria-hidden="true" className="hidden xl:block w-px h-9 bg-white/30 mr-1" />
              <button
                type="button"
                onClick={() => setListFilterTab('ACTIONABLE')}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-[#1070f2]/90 hover:bg-[#1d7dff] border border-white/45 text-white text-xs sm:text-[13px] font-extrabold shadow-[0_6px_16px_-4px_rgba(0,30,90,0.4)] transition cursor-pointer whitespace-nowrap shrink-0 tabular-nums"
              >
                <FileText className="w-4 h-4 shrink-0 text-white" />
                <span>{listSummary.actionableCount} hồ sơ cần xử lý</span>
              </button>

              <span aria-hidden="true" className="hidden sm:block w-px h-8 bg-white/30" />

              <button
                type="button"
                onClick={() => setListFilterTab('ACTIONABLE')}
                className={`inline-flex items-center gap-2 px-4 py-2 rounded-full text-xs sm:text-[13px] font-extrabold transition cursor-pointer whitespace-nowrap shrink-0 tabular-nums ${
                  listSummary.urgentCount > 0
                    ? 'bg-gradient-to-r from-[#ffbf24] to-[#f5a20a] hover:from-[#ffc93c] hover:to-[#fbaf1a] text-[#451a03] shadow-[0_6px_16px_-4px_rgba(245,158,11,0.55)]'
                    : 'bg-white/15 hover:bg-white/25 border border-white/35 text-white'
                }`}
              >
                <Clock className="w-4 h-4 shrink-0" />
                <span>{listSummary.urgentCount} hồ sơ gấp / sắp hết hạn</span>
              </button>
            </div>
          </div>
        </section>

        {actionErrorMsg && (
          <div className="p-3.5 bg-red-50 border border-red-300 rounded-xl flex items-center justify-between gap-2 text-xs font-bold text-red-950">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              <span>{actionErrorMsg}</span>
            </div>
            <button type="button" onClick={() => setActionErrorMsg(null)} className="cursor-pointer px-2">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}
        {actionSuccessMsg && (
          <div className="p-3.5 bg-emerald-50 border border-emerald-300 rounded-xl flex items-center justify-between gap-2 text-xs font-bold text-emerald-950">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>{actionSuccessMsg}</span>
            </div>
            <button type="button" onClick={() => setActionSuccessMsg(null)} className="cursor-pointer px-2">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* 4 THẺ CHỈ SỐ TỔNG QUAN HÀNG ĐỢI SỞ */}
        {currentUser.role === 'OFFICER' ? (
          <div className="flex flex-wrap items-stretch gap-3 tabular-nums">
            {/* 1. Hồ sơ cần xử lý */}
            <button
              type="button"
              onClick={() => setListFilterTab('ACTIONABLE')}
              className="flex-1 basis-[230px] min-w-0 text-left bg-gradient-to-br from-[#eaf3ff] to-[#ddeaff] hover:from-[#e3efff] hover:to-[#d5e6ff] px-3.5 py-3 rounded-2xl border border-[#c7dfff] border-b-[3.5px] border-b-[#1976f2] shadow-[0_6px_18px_-6px_rgba(13,98,232,0.14)] flex flex-col justify-between gap-1.5 transition cursor-pointer"
            >
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-8 h-8 rounded-full bg-[#b8d8ff] text-[#0c4a9c] flex items-center justify-center shrink-0 shadow-xs">
                    <FileCheck2 className="w-4 h-4" />
                  </span>
                  <span className="text-[13px] font-extrabold text-[#0c2d5c] leading-snug truncate">
                    Hồ sơ cần xử lý
                  </span>
                </div>
                <span className="text-2xl leading-none font-black text-[#0d62e8] shrink-0">
                  {listSummary.actionableCount}
                </span>
              </div>
              <p className="text-[11.5px] text-[#3a557c] font-medium leading-snug pl-10 truncate">
                Định mức SLA: {deptLimit} phút / hồ sơ
              </p>
            </button>

            {/* 2. Ưu tiên gấp / Gần hết hạn */}
            <button
              type="button"
              onClick={() => setListFilterTab('ACTIONABLE')}
              className="flex-1 basis-[230px] min-w-0 text-left bg-gradient-to-br from-[#fff4e2] to-[#ffebd1] hover:from-[#ffefd6] hover:to-[#ffe4c2] px-3.5 py-3 rounded-2xl border border-[#faddb5] border-b-[3.5px] border-b-[#f59e0b] shadow-[0_6px_18px_-6px_rgba(217,119,6,0.14)] flex flex-col justify-between gap-1.5 transition cursor-pointer"
            >
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-8 h-8 rounded-full bg-[#ffc436] text-[#c81e1e] flex items-center justify-center shrink-0 shadow-xs">
                    <AlertCircle className="w-4 h-4" />
                  </span>
                  <span className="text-[13px] font-extrabold text-[#c81e1e] leading-snug truncate">
                    Ưu tiên gấp / Gần hết hạn
                  </span>
                </div>
                <span
                  className={`text-2xl leading-none font-black shrink-0 ${
                    listSummary.urgentCount > 0 ? 'text-[#dc2626]' : 'text-[#7c2d12]'
                  }`}
                >
                  {listSummary.urgentCount}
                </span>
              </div>
              <p className="text-[11.5px] text-[#5e4630] font-medium leading-snug pl-10 truncate">
                Quá hạn, sắp quá hạn hoặc Office trả lại
              </p>
            </button>

            {/* 3. Quy trình trình ký Office */}
            <button
              type="button"
              onClick={() => setListFilterTab('ALL')}
              className="flex-1 basis-[230px] min-w-0 text-left bg-gradient-to-br from-[#e0f8ee] to-[#d2f4e6] hover:from-[#d7f5e9] hover:to-[#c8f0e0] px-3.5 py-3 rounded-2xl border border-[#b4e8d3] border-b-[3.5px] border-b-[#10b981] shadow-[0_6px_18px_-6px_rgba(16,185,129,0.14)] flex flex-col justify-between gap-1.5 transition cursor-pointer"
            >
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-8 h-8 rounded-full bg-[#6ee7b7] text-[#065f46] flex items-center justify-center shrink-0 shadow-xs">
                    <Building2 className="w-4 h-4" />
                  </span>
                  <span className="text-[13px] font-extrabold text-[#065f46] leading-snug truncate">
                    Quy trình trình ký Office
                  </span>
                </div>
                <span className="text-2xl leading-none font-black text-[#047857] shrink-0">
                  {listSummary.officeCount}
                </span>
              </div>
              <p className="text-[11.5px] text-[#2b5e4c] font-medium leading-snug pl-10 truncate">
                Đã duyệt dự thảo - Đang trình - Trả lại
              </p>
            </button>

            {/* 4. Thời tiết */}
            <div className="flex-[1.25] basis-[255px] min-w-0 bg-gradient-to-br from-[#f1ebff] to-[#e7ddff] px-3.5 py-2.5 rounded-2xl border border-[#d6c6fa] border-b-[3.5px] border-b-[#8b5cf6] shadow-[0_6px_18px_-6px_rgba(124,58,237,0.14)] flex flex-col justify-between gap-1.5">
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-8 h-8 rounded-full bg-[#d6c5ff] text-[#3b2577] flex items-center justify-center shrink-0 shadow-xs">
                    <CalendarDays className="w-4 h-4" />
                  </span>
                  <div className="flex items-baseline gap-1.5 min-w-0 flex-wrap">
                    <span className="text-[13px] font-extrabold text-[#2e1e6b] leading-snug shrink-0">
                      Thời tiết:
                    </span>
                    <span
                      className={`text-[13px] leading-snug font-black truncate ${
                        weather.isRouteSuspended ? 'text-[#b91c1c]' : 'text-[#065f46]'
                      }`}
                    >
                      {weather.isRouteSuspended
                        ? 'Tạm dừng toàn tuyến'
                        : `Gió cấp ${weather.windForceBeaufort} · Sóng ${weather.waveHeightMeters}m`}
                    </span>
                  </div>
                </div>
              </div>
              <div className="pl-10 flex items-center justify-between gap-2 min-w-0">
                <span className="text-[11px] text-[#4c3a7d] font-medium truncate">
                  {weather.isRouteSuspended
                    ? `Gió cấp ${weather.windForceBeaufort} · Sóng ${weather.waveHeightMeters}m`
                    : 'Tuyến hoạt động bình thường'}
                </span>
                <button
                  type="button"
                  onClick={handleToggleWeatherSuspension}
                  disabled={!canEditDept}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-extrabold text-[10.5px] leading-tight transition cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0 ${
                    weather.isRouteSuspended
                      ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs'
                      : 'bg-[#ffd8dd] hover:bg-[#ffc3cb] text-[#b91c1c]'
                  }`}
                >
                  {weather.isRouteSuspended ? (
                    <Sun className="w-3 h-3 shrink-0" />
                  ) : (
                    <Clock className="w-3 h-3 shrink-0" />
                  )}
                  <span>{weather.isRouteSuspended ? 'Mở lại tuyến' : 'Tạm dừng toàn tuyến'}</span>
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 tabular-nums">
            {/* Card 1: Hồ sơ cần xử lý */}
            <button
              type="button"
              onClick={() => setListFilterTab('ACTIONABLE')}
              className="text-left bg-gradient-to-br from-[#eaf3ff] to-[#ddeaff] hover:from-[#e3efff] hover:to-[#d5e6ff] p-4 sm:p-5 rounded-2xl border border-[#c7dfff] border-b-[3.5px] border-b-[#1976f2] shadow-[0_6px_18px_-6px_rgba(13,98,232,0.14)] flex items-center gap-4 transition cursor-pointer"
            >
              <div className="w-12 h-12 rounded-full bg-[#b8d8ff] text-[#0c4a9c] flex items-center justify-center shrink-0 shadow-xs">
                <FileCheck2 className="w-6 h-6" />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-[13px] font-extrabold text-[#0c2d5c] leading-snug">
                  Hồ sơ cần xử lý
                </p>
                <p className="text-[30px] leading-none font-black text-[#0d62e8]">
                  {listSummary.actionableCount}
                </p>
                <p className="text-[11.5px] text-[#3a557c] font-medium truncate">
                  Định mức SLA: {deptLimit} phút / hồ sơ
                </p>
              </div>
            </button>

            {/* Card 2: Ưu tiên gấp / Gần hết hạn */}
            <button
              type="button"
              onClick={() => setListFilterTab('ACTIONABLE')}
              className="text-left bg-gradient-to-br from-[#fff4e2] to-[#ffebd1] hover:from-[#ffefd6] hover:to-[#ffe4c2] p-4 sm:p-5 rounded-2xl border border-[#faddb5] border-b-[3.5px] border-b-[#f59e0b] shadow-[0_6px_18px_-6px_rgba(217,119,6,0.14)] flex items-center gap-4 transition cursor-pointer"
            >
              <div className="w-12 h-12 rounded-full bg-[#ffc436] text-[#c81e1e] flex items-center justify-center shrink-0 shadow-xs">
                <AlertCircle className="w-6 h-6" />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-[13px] font-extrabold text-[#c81e1e] leading-snug">
                  Ưu tiên gấp / Gần hết hạn
                </p>
                <p className={`text-[30px] leading-none font-black ${listSummary.urgentCount > 0 ? 'text-[#dc2626]' : 'text-[#7c2d12]'}`}>
                  {listSummary.urgentCount}
                </p>
                <p className="text-[11.5px] text-[#5e4630] font-medium truncate">
                  Quá hạn, sắp quá hạn hoặc Office trả lại
                </p>
              </div>
            </button>

            {/* Card 3: Quy trình trình ký Office */}
            <button
              type="button"
              onClick={() => setListFilterTab('ALL')}
              className="text-left bg-gradient-to-br from-[#e0f8ee] to-[#d2f4e6] hover:from-[#d7f5e9] hover:to-[#c8f0e0] p-4 sm:p-5 rounded-2xl border border-[#b4e8d3] border-b-[3.5px] border-b-[#10b981] shadow-[0_6px_18px_-6px_rgba(16,185,129,0.14)] flex items-center gap-4 transition cursor-pointer"
            >
              <div className="w-12 h-12 rounded-full bg-[#6ee7b7] text-[#065f46] flex items-center justify-center shrink-0 shadow-xs">
                <Building2 className="w-6 h-6" />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-[13px] font-extrabold text-[#065f46] leading-snug">
                  Quy trình trình ký Office
                </p>
                <p className="text-[30px] leading-none font-black text-[#047857]">
                  {listSummary.officeCount}
                </p>
                <p className="text-[11.5px] text-[#2b5e4c] font-medium truncate">
                  Đã duyệt dự thảo - Đang trình - Trả lại
                </p>
              </div>
            </button>

            {/* Card 4: Thời tiết tuyến thời gian thực */}
            <div className="bg-gradient-to-br from-[#f1ebff] to-[#e7ddff] p-4 sm:p-5 rounded-2xl border border-[#d6c6fa] border-b-[3.5px] border-b-[#8b5cf6] shadow-[0_6px_18px_-6px_rgba(124,58,237,0.14)] flex items-center gap-4">
              <div className="w-12 h-12 rounded-full bg-[#d6c5ff] text-[#3b2577] flex items-center justify-center shrink-0 shadow-xs">
                <CalendarDays className="w-6 h-6" />
              </div>
              <div className="min-w-0 flex-1 space-y-1.5">
                <p className="text-[13px] font-extrabold text-[#2e1e6b] leading-snug">
                  Thời tiết tuyến thời gian thực
                </p>
                <p
                  className={`text-[17px] leading-tight font-black ${
                    weather.isRouteSuspended ? 'text-[#b91c1c]' : 'text-[#065f46]'
                  }`}
                >
                  {weather.isRouteSuspended
                    ? 'Đang tạm dừng toàn tuyến'
                    : `Gió cấp ${weather.windForceBeaufort} · Sóng ${weather.waveHeightMeters}m`}
                </p>
                {isOfficerOrAdmin ? (
                  <button
                    type="button"
                    onClick={handleToggleWeatherSuspension}
                    disabled={!canEditDept}
                    className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full font-extrabold text-[11.5px] transition cursor-pointer disabled:opacity-50 whitespace-nowrap ${
                      weather.isRouteSuspended
                        ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs'
                        : 'bg-[#ffd8dd] hover:bg-[#ffc3cb] text-[#b91c1c]'
                    }`}
                  >
                    {weather.isRouteSuspended ? (
                      <Sun className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <Clock className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>{weather.isRouteSuspended ? 'Mở lại tuyến' : 'Tạm dừng toàn tuyến'}</span>
                  </button>
                ) : (
                  <p className="text-[11.5px] text-[#4c3a7d] font-medium">
                    {weather.isRouteSuspended
                      ? `Gió cấp ${weather.windForceBeaufort} · Sóng ${weather.waveHeightMeters}m`
                      : 'Tuyến hoạt động bình thường'}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        {/* THANH BỘ LỌC & TÌM KIẾM */}
        <div className="bg-white/95 px-4 py-3 rounded-2xl border border-[#dce8f7] shadow-[0_4px_16px_-6px_rgba(12,62,136,0.08)] flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5 self-start">
            <button
              type="button"
              onClick={() => setListFilterTab('ACTIONABLE')}
              className={`inline-flex items-center gap-2 px-4 py-2 rounded-full text-xs sm:text-[13px] font-extrabold transition cursor-pointer whitespace-nowrap shrink-0 tabular-nums ${
                listFilterTab === 'ACTIONABLE'
                  ? 'bg-gradient-to-r from-[#0b66e4] to-[#1474f5] text-white shadow-[0_6px_14px_-4px_rgba(13,98,232,0.5)]'
                  : 'bg-[#f1f5fb] hover:bg-[#e5eefb] text-[#1e3a5f] border border-[#dbe6f5]'
              }`}
            >
              <List className="w-4 h-4 shrink-0" />
              <span>Cần xử lý ({listSummary.actionableCount})</span>
              <span
                className={`w-4 h-4 rounded-full inline-flex items-center justify-center ${
                  listFilterTab === 'ACTIONABLE'
                    ? 'bg-white text-[#0b66e4]'
                    : 'bg-[#cbd8ec] text-[#355078]'
                }`}
              >
                <ChevronRight className="w-3 h-3 stroke-[2.8]" />
              </span>
            </button>

            <button
              type="button"
              onClick={() => setListFilterTab('ALL')}
              className={`inline-flex items-center gap-2 px-4 py-2 rounded-full text-xs sm:text-[13px] font-extrabold transition cursor-pointer whitespace-nowrap shrink-0 tabular-nums ${
                listFilterTab === 'ALL'
                  ? 'bg-gradient-to-r from-[#0b66e4] to-[#1474f5] text-white shadow-[0_6px_14px_-4px_rgba(13,98,232,0.5)]'
                  : 'bg-[#f1f5fb] hover:bg-[#e5eefb] text-[#1e3a5f] border border-[#dbe6f5]'
              }`}
            >
              <List className="w-4 h-4 shrink-0" />
              <span>Tất cả hồ sơ Sở ({listSummary.total})</span>
              <span
                className={`w-4 h-4 rounded-full inline-flex items-center justify-center ${
                  listFilterTab === 'ALL'
                    ? 'bg-white text-[#0b66e4]'
                    : 'bg-[#cbd8ec] text-[#355078]'
                }`}
              >
                <ChevronRight className="w-3 h-3 stroke-[2.8]" />
              </span>
            </button>
          </div>

          <div className="relative w-full md:w-[380px] lg:w-[440px]">
            <Search className="w-4 h-4 text-[#4b678f] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={listSearch}
              onChange={(e) => setListSearch(e.target.value)}
              placeholder="Tìm mã hồ sơ, tên tàu, số đăng ký, thuyền trưởng..."
              className="w-full pl-10 pr-8 py-2 text-xs sm:text-[13px] border border-[#c8d8ed] focus:border-[#0d62e8] focus:ring-2 focus:ring-blue-100 rounded-full bg-white text-slate-800 placeholder:text-slate-400 outline-none transition"
            />
            {listSearch && (
              <button
                type="button"
                onClick={() => setListSearch('')}
                aria-label="Xóa từ khóa tìm kiếm"
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* BẢNG DANH SÁCH HỒ SƠ CẦN XỬ LÝ THEO THỨ TỰ ƯU TIÊN */}
        <div className="bg-white rounded-2xl border border-[#d6e4f5] shadow-[0_8px_24px_-8px_rgba(12,62,136,0.10)] overflow-hidden text-xs">
          {/* Thanh tiêu đề bảng màu xanh dương nổi bật */}
          <div className="px-4 sm:px-5 py-3 bg-gradient-to-r from-[#0764df] via-[#0e71eb] to-[#1a7ef5] flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-2 text-white">
              <List className="w-4 h-4 shrink-0" />
              <span className="text-sm sm:text-[15px] font-extrabold tracking-tight tabular-nums">
                Danh sách hồ sơ ({filteredListItems.length} hồ sơ)
              </span>
            </div>

            <div className="inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full bg-[#dbeeff] text-[#0b3975] text-[11.5px] font-bold">
              <Zap className="w-3.5 h-3.5 text-[#1a7cf2] shrink-0" />
              <span>Thứ tự ưu tiên: Khẩn cấp / Quá hạn → Gần hết hạn SLA → Giờ rời bến sớm nhất</span>
            </div>
          </div>

          {filteredListItems.length === 0 ? (
            <div className="p-10 text-center space-y-3">
              <p className="text-slate-600 font-bold text-sm">
                {listFilterTab === 'ACTIONABLE'
                  ? 'Hiện không có hồ sơ nào đang chờ Phòng An toàn giao thông xử lý.'
                  : 'Không có hồ sơ nào khớp từ khóa tìm kiếm.'}
              </p>
              {listFilterTab === 'ACTIONABLE' && listSummary.total > 0 && (
                <button
                  type="button"
                  onClick={() => setListFilterTab('ALL')}
                  className="px-4 py-2 bg-[#eff6ff] hover:bg-[#dbeafe] text-[#0c4a9c] border border-[#bfdbfe] rounded-full font-bold text-xs cursor-pointer transition"
                >
                  Xem toàn bộ {listSummary.total} hồ sơ Sở
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse min-w-[880px]">
                <thead className="bg-[#eef5ff] text-[#0c2d5c] font-extrabold text-[12px] border-b border-[#d9e6f7]">
                  <tr>
                    <th className="py-3 px-4">
                      <span className="inline-flex items-center gap-1.5">
                        <Ship className="w-3.5 h-3.5 text-[#174b8c] shrink-0" />
                        <span>Mức ưu tiên &amp; Hạn SLA</span>
                      </span>
                    </th>
                    <th className="py-3 px-4">
                      <span className="inline-flex items-center gap-1.5">
                        <Tag className="w-3.5 h-3.5 text-[#174b8c] shrink-0" />
                        <span>Hồ sơ &amp; Phương tiện</span>
                      </span>
                    </th>
                    <th className="py-3 px-4">
                      <span className="inline-flex items-center gap-1.5">
                        <Settings className="w-3.5 h-3.5 text-[#174b8c] shrink-0" />
                        <span>Hành trình &amp; Tải trọng</span>
                      </span>
                    </th>
                    <th className="py-3 px-4">
                      <span className="inline-flex items-center gap-1.5">
                        <ShieldCheck className="w-3.5 h-3.5 text-[#174b8c] shrink-0" />
                        <span>Trạng thái &amp; Thời tiết R7</span>
                      </span>
                    </th>
                    <th className="py-3 px-4 text-right">
                      <span className="inline-flex items-center justify-end gap-1.5">
                        <LayoutGrid className="w-3.5 h-3.5 text-[#174b8c] shrink-0" />
                        <span>Thao tác</span>
                      </span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e6effa] tabular-nums">
                  {listPagination.pageItems.map((item) => {
                    const { trip: t, st, clock, remainingMinutes, isOverdue, isUrgentNearExpiry } = item;
                    const stInfo = getStatusInfo(t.status);
                    const pct = Math.min(100, Math.max(0, roundMetric1((clock.netMinutes / deptLimit) * 100)));
                    const wxRec = t.weatherCheckRecord;

                    const slaCellBg = isOverdue
                      ? 'bg-[#fff2f3]'
                      : isUrgentNearExpiry
                      ? 'bg-[#fffbeb]'
                      : st === 'DA_CAP_PHEP'
                      ? 'bg-emerald-50/40'
                      : 'bg-white';

                    const statusBadgeTone =
                      st === 'DA_CAP_PHEP'
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : st === 'OFFICE_TRA_LAI' || st === 'TAM_GIU_BIEN_PHONG'
                        ? 'bg-rose-50 text-rose-700 border-rose-200'
                        : st === 'TAM_DUNG_THOI_TIET'
                        ? 'bg-slate-100 text-slate-700 border-slate-200'
                        : st === 'DANG_TRINH_OFFICE' || st === 'DA_DUYET'
                        ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                        : 'bg-[#e9f0ff] text-[#1755cc] border-[#d0e0ff]';

                    return (
                      <tr
                        key={t.id}
                        className="bg-white hover:bg-[#f6faff] transition-colors"
                      >
                        {/* Cột 1: Mức ưu tiên & Hạn SLA */}
                        <td className={`py-4 px-4 align-middle w-56 border-r border-[#eef3fa] ${slaCellBg}`}>
                          <div className="space-y-2">
                            {st === 'DA_CAP_PHEP' ? (
                              <div className="space-y-0.5">
                                <span className="font-extrabold text-[13px] text-emerald-700 inline-flex items-center gap-1.5">
                                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                                  <span>Đã cấp phép</span>
                                </span>
                                <span className="text-[11.5px] text-emerald-700/80 font-medium block">
                                  Hoàn tất quy trình Sở
                                </span>
                              </div>
                            ) : st === 'TAM_DUNG_THOI_TIET' ? (
                              <div className="space-y-0.5">
                                <span className="font-extrabold text-[13px] text-slate-700 inline-flex items-center gap-1.5">
                                  <CloudRain className="w-4 h-4 shrink-0 text-slate-500" />
                                  <span>Tạm dừng SLA</span>
                                </span>
                                <span className="text-[11.5px] text-slate-500 font-medium block">
                                  Đang tạm dừng do thời tiết
                                </span>
                              </div>
                            ) : isOverdue ? (
                              <div className="space-y-1">
                                <span className="font-black text-[13.5px] text-[#d9162d] flex items-center gap-1.5">
                                  <AlertTriangle className="w-4 h-4 shrink-0 fill-[#d9162d] text-white" />
                                  <span>
                                    {st === 'TAM_GIU_BIEN_PHONG'
                                      ? 'Khẩn cấp · BP tạm giữ'
                                      : `Quá hạn +${clock.overdueMinutes || roundOverdueMinutes(clock.netMinutes - deptLimit)} phút`}
                                  </span>
                                </span>
                                <span className="text-[12px] text-[#c81e1e] font-semibold flex items-center gap-1.5">
                                  <Clock className="w-3.5 h-3.5 shrink-0" />
                                  <span>Đã xử lý {formatMetric1(clock.netMinutes)}/{deptLimit}p</span>
                                </span>
                              </div>
                            ) : isUrgentNearExpiry ? (
                              <div className="space-y-1">
                                <span className="font-black text-[13px] text-amber-800 flex items-center gap-1.5">
                                  <Clock className="w-4 h-4 shrink-0 text-amber-600" />
                                  <span>Gấp · Còn {formatMetric1(Math.max(0, remainingMinutes))} phút</span>
                                </span>
                                <span className="text-[12px] text-amber-800/90 font-semibold block">
                                  {st === 'OFFICE_TRA_LAI'
                                    ? 'Office trả lại cần xử lý ngay'
                                    : `Đã qua ${formatMetric1(clock.netMinutes)}/${deptLimit}p`}
                                </span>
                              </div>
                            ) : (
                              <div className="space-y-1">
                                <span className="font-extrabold text-[13px] text-[#07244d] flex items-center gap-1.5">
                                  <Clock className="w-4 h-4 text-[#0d62e8] shrink-0" />
                                  <span>Còn {formatMetric1(Math.max(0, remainingMinutes))} phút</span>
                                </span>
                                <span className="text-[12px] text-slate-500 font-medium block">
                                  Đã qua {formatMetric1(clock.netMinutes)}/{deptLimit}p
                                </span>
                              </div>
                            )}

                            {st !== 'DA_CAP_PHEP' && st !== 'TAM_DUNG_THOI_TIET' && (
                              <div className="w-full h-2 bg-slate-200/80 rounded-full overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${
                                    isOverdue
                                      ? 'bg-gradient-to-r from-[#dc2626] to-[#e11d48]'
                                      : isUrgentNearExpiry
                                      ? 'bg-amber-500'
                                      : 'bg-[#0d62e8]'
                                  }`}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            )}
                          </div>
                        </td>

                        {/* Cột 2: Hồ sơ & Phương tiện */}
                        <td className="py-4 px-4 align-middle border-r border-[#eef3fa]">
                          <div className="space-y-1">
                            <p className="font-extrabold text-[#1266e3] text-[12.5px] font-mono tracking-tight">
                              {t.tripNumber}
                            </p>
                            <p className="font-black text-[#0b2144] text-[14px] leading-snug">
                              Tàu {t.vesselName}{' '}
                              <span className="font-mono text-[#334e75] font-semibold text-[12.5px]">
                                ({t.vesselRegNumber})
                              </span>
                            </p>
                            <p className="text-[12px] text-[#3a5377] font-medium flex items-center gap-1.5">
                              <User className="w-3.5 h-3.5 text-[#5b77a3] shrink-0" />
                              <span>
                                Thuyền trưởng: {t.captainName}
                                {t.orderNumber ? ` · GP: ${t.orderNumber}` : ''}
                              </span>
                            </p>
                          </div>
                        </td>

                        {/* Cột 3: Hành trình & Tải trọng */}
                        <td className="py-4 px-4 align-middle border-r border-[#eef3fa]">
                          <div className="space-y-1">
                            <p className="font-bold text-[#0f294d] text-[13px] flex items-center gap-1.5">
                              <Anchor className="w-3.5 h-3.5 text-[#254573] shrink-0" />
                              <span>{t.routeName}</span>
                            </p>
                            <p className="text-[12px] text-[#28456e] font-medium flex items-center gap-1.5">
                              <Calendar className="w-3.5 h-3.5 text-[#4a6996] shrink-0" />
                              <span>
                                Rời {t.departurePortName} : {formatDateTime(t.scheduledDepartureTime)}
                              </span>
                            </p>
                            <p className="text-[12px] text-[#385378] font-medium flex items-center gap-1.5">
                              <Users className="w-3.5 h-3.5 text-[#4a6996] shrink-0" />
                              <span>
                                {t.passengerCount} hành khách · {t.crewMembers.length} thuyền viên · {t.cargoTons} tấn
                              </span>
                            </p>
                          </div>
                        </td>

                        {/* Cột 4: Trạng thái & Thời tiết R7 */}
                        <td className="py-4 px-4 align-middle border-r border-[#eef3fa]">
                          <div className="space-y-2">
                            <span
                              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-[12px] font-extrabold ${statusBadgeTone}`}
                            >
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              <span>{stInfo.label}</span>
                            </span>
                            <p className="text-[12px] text-[#334e75] font-medium flex items-center gap-1.5">
                              <Cloud className="w-3.5 h-3.5 text-[#4c94e6] shrink-0 fill-[#8cc3fa]" />
                              <span>
                                {wxRec ? (
                                  <>
                                    Thời tiết R7:{' '}
                                    <strong className={wxRec.isSafe ? 'text-emerald-700' : 'text-rose-700'}>
                                      {wxRec.isSafe ? 'Đạt' : 'Nguy hiểm'}
                                    </strong>{' '}
                                    (Gió c.{wxRec.windForceBeaufort}, sóng {wxRec.waveHeightMeters}m)
                                  </>
                                ) : (
                                  <span>Thời tiết R7: Tự động chốt khi mở xử lý</span>
                                )}
                              </span>
                            </p>
                          </div>
                        </td>

                        {/* Cột 5: Thao tác */}
                        <td className="py-4 px-4 align-middle text-right">
                          <button
                            type="button"
                            onClick={() => handleOpenProcessTrip(t)}
                            className={`px-5 py-2.5 rounded-xl font-extrabold text-[13px] inline-flex items-center justify-center gap-2 cursor-pointer transition whitespace-nowrap ${
                              st === 'DA_CAP_PHEP'
                                ? 'bg-white hover:bg-[#eff6ff] text-[#0c3572] border border-[#c6daf5]'
                                : isOverdue
                                ? 'bg-gradient-to-r from-[#e11d2f] to-[#dc1428] hover:from-[#c81425] hover:to-[#b91020] text-white shadow-[0_6px_14px_-4px_rgba(220,20,40,0.55)]'
                                : 'bg-gradient-to-r from-[#0a5fd6] to-[#1474f5] hover:from-[#084db3] hover:to-[#0d62d6] text-white shadow-[0_6px_14px_-4px_rgba(13,98,232,0.45)]'
                            }`}
                          >
                            <span>{st === 'DA_CAP_PHEP' ? 'Chi tiết' : 'Xử lý'}</span>
                            <ArrowRight className="w-4 h-4 shrink-0" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <PaginationBar
            currentPage={listPagination.currentPage}
            totalPages={listPagination.totalPages}
            totalItems={listPagination.totalItems}
            pageSize={listPagination.pageSize}
            startIndex={listPagination.startIndex}
            endIndex={listPagination.endIndex}
            onPageChange={listPagination.setCurrentPage}
            itemLabel="hồ sơ"
          />
        </div>

        {/* MODAL TẠM DỪNG TOÀN TUYẾN DO THỜI TIẾT (từ màn hình danh sách) */}
        {showWeatherSuspendModal &&
          typeof document !== 'undefined' &&
          createPortal(
            <div className="fixed inset-0 z-[100] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4">
              <div className="bg-white rounded-2xl p-5 sm:p-6 max-w-md w-full max-h-[92dvh] overflow-y-auto shadow-2xl border border-rose-200 space-y-4 text-xs">
                <h3 className="text-sm font-black text-rose-950 uppercase">
                  Kích hoạt Tạm dừng toàn tuyến do thời tiết xấu
                </h3>
                <p className="text-slate-600">
                  Toàn bộ hồ sơ đang chờ Sở xử lý sẽ tự động chuyển sang <strong>Tạm dừng thời tiết</strong> và dừng đếm đồng hồ SLA.
                </p>
                <textarea
                  rows={3}
                  value={weatherSuspendReason}
                  onChange={(e) => setWeatherSuspendReason(e.target.value)}
                  className="w-full p-2.5 border border-slate-300 rounded-xl"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowWeatherSuspendModal(false)}
                    className="px-4 py-2 bg-slate-100 rounded-xl font-semibold cursor-pointer"
                  >
                    Hủy
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmWeatherSuspend}
                    className="px-4 py-2 bg-rose-600 text-white rounded-xl font-bold cursor-pointer"
                  >
                    Xác nhận tạm dừng toàn tuyến
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )}
      </div>
    );
  }

  if (!trip) {
    return (
      <div className="p-8 text-center bg-white rounded-2xl border border-slate-200 space-y-3">
        <p className="text-slate-600 text-sm font-bold">
          Hiện chưa có hồ sơ nào đang chờ Phòng An toàn giao thông (Sở Xây dựng) xử lý.
        </p>
        <button
          type="button"
          onClick={() => setViewMode('LIST')}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold cursor-pointer"
        >
          Quay lại danh sách hồ sơ
        </button>
      </div>
    );
  }

  const openReturnFaultModal = (initialParty: 'BQL_CANG' | 'CHU_TAU') => {
    setActionErrorMsg(null);
    setFaultParty(initialParty);
    if (initialParty === 'BQL_CANG') {
      if (paxMismatch || cargoMismatch) {
        setPortReturnScope('bql_lech_doi_chieu');
      } else if (!pi?.feeVerified) {
        setPortReturnScope('bql_thieu_xac_minh_phi');
      } else {
        setPortReturnScope('bql_sai_kiem_tra_ben');
      }
    } else {
      if (paxMismatch) setCaptainReturnScope('sua_hanh_khach');
      else if (cargoMismatch) setCaptainReturnScope('sua_thong_tin_chung');
      else setCaptainReturnScope('bo_sung_chung_tu');
    }
    setReturnFaultReason('');
    setShowReturnFaultModal(true);
  };

  const handleConfirmReturnByFault = () => {
    setActionErrorMsg(null);
    if (!returnFaultReason.trim() || returnFaultReason.trim().length < 5) {
      setActionErrorMsg('Vui lòng nhập rõ lý do không đạt và yêu cầu khắc phục (tối thiểu 5 ký tự).');
      return;
    }

    if (faultParty === 'BQL_CANG') {
      const res = repository.returnTripToPortFromDept(
        trip.id,
        currentUser,
        returnFaultReason.trim(),
        portReturnScope
      );
      if (!res.success) {
        setActionErrorMsg(res.error || 'Không thể trả hồ sơ về BQL Cảng.');
        return;
      }
      setShowReturnFaultModal(false);
      setReturnFaultReason('');
      setActionSuccessMsg(
        `Đã xác định sai do Ban Quản lý Cảng → Trả hồ sơ ${trip.tripNumber} về BQL Cảng (${trip.departurePortName}) để rà soát lại (đồng hồ SLA Sở tạm dừng).`
      );
      return;
    }

    const res = repository.returnTripToCaptainFromDept(
      trip.id,
      currentUser,
      returnFaultReason.trim(),
      captainReturnScope
    );
    if (!res.success) {
      setActionErrorMsg(res.error || 'Không thể trả hồ sơ về Chủ tàu.');
      return;
    }
    setShowReturnFaultModal(false);
    setReturnFaultReason('');
    setActionSuccessMsg(
      `Đã xác định sai do Chủ tàu → Trả hồ sơ ${trip.tripNumber} về tài khoản Chủ tàu (${trip.captainName}). Sau khi sửa, Chủ tàu nộp lại sẽ chuyển thẳng về Chuyên viên Phòng ATGT.`
    );
  };

  const handleSaveDraftOrderNumber = (
    customNumber?: string,
    showInModal = false
  ) => {
    if (isPermitLocked) return;
    setActionErrorMsg(null);
    const targetValue = (customNumber ?? permitOrderNumber).trim();
    if (!targetValue) {
      const msg = 'Vui lòng nhập Số Giấy phép dự thảo hợp lệ.';
      setActionErrorMsg(msg);
      if (showInModal) setDraftModalNotice(msg);
      return;
    }
    const res = repository.updateDraftPermitOrderNumber(trip.id, currentUser, targetValue);
    if (!res.success || !res.trip) {
      const msg = res.error || 'Không thể lưu Số Giấy phép dự thảo.';
      setActionErrorMsg(msg);
      if (showInModal) setDraftModalNotice(msg);
      return;
    }
    setPermitOrderNumber(res.trip.orderNumber || targetValue);
    const okMsg = `Đã cập nhật Số Giấy phép dự thảo: ${res.trip.orderNumber || targetValue}.`;
    setActionSuccessMsg(okMsg);
    if (showInModal) {
      setDraftModalNotice(okMsg);
      window.setTimeout(() => setDraftModalNotice(null), 4000);
    }
  };

  const handleUseAutoPermitNumber = (showInModal = false) => {
    if (isPermitLocked) return;
    const nextNum = repository.getSuggestedNextPermitNumber(trip.departurePortId);
    setPermitOrderNumber(nextNum);
    if (canEditDept) {
      handleSaveDraftOrderNumber(nextNum, showInModal);
    } else if (showInModal) {
      setDraftModalNotice(`Số đề xuất tự động: ${nextNum}`);
    }
  };

  const handleApplyAutoNumberingConfig = (
    closePanels: () => void,
    showInModal = false
  ) => {
    if (isPermitLocked) return;
    const savedCfg = repository.savePermitNumberingConfig(
      {
        autoIncrement: autoIncrementPermitNext,
        nextSequence: cfgNextSeq,
        seqPadding: cfgSeqPadding,
        pattern: cfgPattern,
      },
      currentUser
    );
    const freshSuggested = repository.formatPermitNumber(
      savedCfg.nextSequence,
      trip.departurePortId
    );
    setPermitOrderNumber(freshSuggested);
    if (canEditDept) {
      repository.updateDraftPermitOrderNumber(trip.id, currentUser, freshSuggested);
    }
    closePanels();
    const okMsg = `Đã thiết lập đánh số tự động và cập nhật số dự thảo thành ${freshSuggested}.`;
    setActionSuccessMsg(okMsg);
    if (showInModal) {
      setDraftModalNotice(okMsg);
      window.setTimeout(() => setDraftModalNotice(null), 4000);
    }
  };

  const handleApproveDraft = async () => {
    if (isPermitLocked) return;
    setActionErrorMsg(null);
    const res = repository.approveDeptDraft(trip.id, currentUser, new Date(), permitOrderNumber);
    if (!res.success || !res.trip) {
      setActionErrorMsg(res.error || 'Không thể duyệt dự thảo Giấy phép.');
      return;
    }
    if (res.trip.orderNumber) {
      setPermitOrderNumber(res.trip.orderNumber);
    }
    const linkedIncoming = repository
      .getIncomingDossiers()
      .find((d) => d.tripId === res.trip!.id || d.tripNumber === res.trip!.tripNumber);
    const archiveRes = await dossierArchiveService.archiveApprovedOrIssuedTrip(res.trip, {
      stage: 'DRAFT_APPROVED',
      vessel,
      incomingDossier: linkedIncoming,
      actorName: currentUser.fullName,
    });
    setActionSuccessMsg(
      archiveRes.success
        ? `Đã duyệt dự thảo Giấy phép số ${res.trip.orderNumber} cho ${trip.tripNumber} và tự động lưu trữ vào Server (CAPLENHVAORA/${archiveRes.folderPath} — thời hạn 5 năm). Chuyên viên có thể xuất Word/PDF trình ký Office.`
        : `Đã duyệt dự thảo Giấy phép số ${res.trip.orderNumber} cho ${trip.tripNumber}. Chuyên viên có thể xem/tải bản trình Office (chưa có dấu đỏ) và đánh dấu Đã trình Office.`
    );
  };

  const handleMarkSubmittedOffice = () => {
    if (isPermitLocked) return;
    setActionErrorMsg(null);
    const res = repository.markSubmittedToOffice(trip.id, currentUser, officeDocRef);
    if (!res.success) {
      setActionErrorMsg(res.error || 'Không thể cập nhật trạng thái Đã trình Office.');
      return;
    }
    setActionSuccessMsg(
      `Đã đánh dấu trình hồ sơ lên phần mềm Office (đồng hồ SLA 60 phút của Sở vẫn đang tiếp tục đếm cho đến khi tải Giấy phép ký số lên ứng dụng).`
    );
  };

  const handleConfirmOfficeReturn = () => {
    if (isPermitLocked) return;
    setActionErrorMsg(null);
    const res = repository.recordOfficeReturn(trip.id, currentUser, {
      returnerRole: officeReturnerRole,
      nhomLoi: officeErrorGroup,
      reason: officeReturnReason,
    });
    if (!res.success) {
      setActionErrorMsg(res.error || 'Không thể ghi nhận Office trả lại.');
      return;
    }
    setShowOfficeReturnModal(false);
    setOfficeReturnReason('');
    setActionSuccessMsg(
      `Đã ghi nhận Office trả lại (${
        officeErrorGroup === 'loi_xu_ly' ? 'Lỗi xử lý' : 'Lỗi hồ sơ'
      }). Có thể trả Chủ tàu/BQL Cảng hoặc chỉnh sửa và trình lại.`
    );
  };

  const handleUploadSignedPdfFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || isPermitLocked) return;

    setIsUploadingPdf(true);
    setActionErrorMsg(null);
    try {
      const saved = await fileStorageService.saveUploadedFile(file, `office_signed_${trip.tripNumber}`);
      const inlineDataUrl = saved.optimizedDataUrl || saved.previewUrl || '';
      if (inlineDataUrl) {
        void cacheIssuedPermitLocally(trip.id, inlineDataUrl);
      }
      const stagedUrl =
        inlineDataUrl ||
        `/local-archive/${encodeURIComponent(trip.tripNumber)}/${encodeURIComponent(file.name)}`;

      setPendingPermitFile(file);
      setPermitPdfName(file.name);
      setPermitPdfUrl(stagedUrl);
      setPermitPdfDataUrl(inlineDataUrl);
      setPermitServerPath('');
      setActionSuccessMsg(
        `Đã chọn bản Giấy phép chính thức "${file.name}". Hệ thống sẽ tự động lưu lên Server khi nhấn "Phát hành Giấy phép lên ứng dụng".`
      );
    } catch (err: any) {
      setActionErrorMsg(err?.message || 'Không thể đọc tệp Giấy phép đã chọn.');
    } finally {
      setIsUploadingPdf(false);
    }
  };

  const handlePublishPermit = async () => {
    if (isPermitLocked) {
      setActionErrorMsg(
        'Hồ sơ đã phát hành Giấy phép lên ứng dụng — thông tin Giấy phép đã được khóa cố định, không thể thay đổi.'
      );
      return;
    }
    setActionErrorMsg(null);
    setIsUploadingPdf(true);
    try {
      const issuedIso = permitIssuedAtLocal
        ? new Date(permitIssuedAtLocal).toISOString()
        : new Date().toISOString();
      const defaultPdfFileName =
        permitPdfName || `Giay_Phep_${permitOrderNumber.replace(/[\/\\\s]+/g, '_')}.pdf`;

      // Tự động lưu bản Giấy phép chính thức đã tải lên vào Server khi nhấn nút Phát hành Giấy phép lên ứng dụng
      let resolvedPdfUrl = permitPdfUrl;
      let resolvedPdfName = defaultPdfFileName;
      let resolvedServerPath = permitServerPath;

      if (pendingPermitFile) {
        try {
          const uploaded = await dossierArchiveService.uploadBlobToDossier(
            trip.tripNumber,
            'lenh-cap-phep',
            pendingPermitFile,
            {
              fileName: pendingPermitFile.name,
              mimeType: pendingPermitFile.type || 'application/pdf',
              category: 'ISSUED_ORDER_PDF',
              categoryName: 'Giấy phép rời cảng chính thức đã ký số trên Office',
              note: `Chuyên viên ${currentUser.fullName} phát hành Giấy phép số ${permitOrderNumber}`,
              uploadedByName: currentUser.fullName,
              overwriteSameName: true,
            }
          );
          resolvedPdfUrl = uploaded.downloadUrl;
          resolvedPdfName = uploaded.originalFileName || pendingPermitFile.name;
          resolvedServerPath = uploaded.relativePath;
          setPermitPdfUrl(resolvedPdfUrl);
          setPermitServerPath(resolvedServerPath);
        } catch {
          // Tiếp tục phát hành kèm lưu dự phòng qua archiveApprovedOrIssuedTrip & Firestore
        }
      }

      const res = repository.publishOfficePermit(trip.id, currentUser, {
        orderNumber: permitOrderNumber,
        issuedAt: issuedIso,
        pdfUrl:
          resolvedPdfUrl ||
          `/api/dossiers/${encodeURIComponent(trip.tripNumber)}/files/lenh-cap-phep/${encodeURIComponent(
            resolvedPdfName
          )}`,
        pdfName: resolvedPdfName,
        serverPath: resolvedServerPath || undefined,
        signerName: permitSignerName,
        autoIncrementNext: autoIncrementPermitNext,
      });
      if (!res.success || !res.trip) {
        setActionErrorMsg(res.error || 'Không thể phát hành Giấy phép.');
        return;
      }
      const latestNumCfg = repository.getPermitNumberingConfig();
      setCfgNextSeq(latestNumCfg.nextSequence);

      // Tự động lưu trọn bộ hồ sơ & Giấy phép (PDF + Word + JSON + giấy tờ đính kèm) vào Server theo quy định lưu trữ 5 năm
      const linkedIncoming = repository
        .getIncomingDossiers()
        .find((d) => d.tripId === res.trip!.id || d.tripNumber === res.trip!.tripNumber);
      const archiveRes = await dossierArchiveService.archiveApprovedOrIssuedTrip(res.trip, {
        stage: 'PERMIT_ISSUED',
        vessel,
        incomingDossier: linkedIncoming,
        actorName: currentUser.fullName,
        uploadedPermitFile: pendingPermitFile,
      });

      let finalIssuedTrip = res.trip;
      if (archiveRes.success && archiveRes.permitPdfUrl) {
        finalIssuedTrip = repository.saveTrip({
          ...res.trip,
          issuedPdfUrl: archiveRes.permitPdfUrl,
          issuedPdfName: archiveRes.permitPdfName || res.trip.issuedPdfName,
          issuedPdfServerPath: archiveRes.permitPdfServerPath || res.trip.issuedPdfServerPath,
        });
        setPermitPdfUrl(finalIssuedTrip.issuedPdfUrl || archiveRes.permitPdfUrl);
        if (finalIssuedTrip.issuedPdfServerPath) {
          setPermitServerPath(finalIssuedTrip.issuedPdfServerPath);
        }
      }

      // Đồng bộ bản phát hành bất biến lên Firestore `/issued_permits/{tripId}` & bộ đệm cục bộ để tất cả nhóm tài khoản liên quan đều xem được
      const permitBlobForSync = pendingPermitFile || archiveRes.permitPdfBlob || null;
      const fsSyncRes = await publishIssuedPermitToFirestore(finalIssuedTrip, {
        file: permitBlobForSync,
        fileDataUrl: permitPdfDataUrl || (resolvedPdfUrl.startsWith('data:') ? resolvedPdfUrl : null),
        fileName: finalIssuedTrip.issuedPdfName || resolvedPdfName,
        mimeType: pendingPermitFile?.type || archiveRes.permitPdfBlob?.type || 'application/pdf',
        serverUrl: finalIssuedTrip.issuedPdfUrl,
        serverPath: finalIssuedTrip.issuedPdfServerPath,
        publishedByName: currentUser.fullName,
      });

      setPendingPermitFile(null);
      setPermitPdfDataUrl('');

      const syncSummary = fsSyncRes.synced
        ? ' Đã khóa cố định thông tin Giấy phép và đồng bộ tệp phát hành đến Chủ tàu, BQL Cảng, Lãnh đạo Sở và Biên phòng.'
        : ` Đã khóa cố định thông tin Giấy phép và gửi thông báo cho Chủ tàu, BQL Cảng và Biên phòng tại ${trip.departurePortName}.`;

      setActionSuccessMsg(
        archiveRes.success
          ? `Đã phát hành Giấy phép rời cảng số ${finalIssuedTrip.orderNumber} lên ứng dụng và lưu trữ vào Server (CAPLENHVAORA/${archiveRes.folderPath} · ${archiveRes.filesCount ?? 1} tệp).${syncSummary}`
          : `Đã phát hành Giấy phép rời cảng số ${finalIssuedTrip.orderNumber} lên ứng dụng!${syncSummary}`
      );
    } finally {
      setIsUploadingPdf(false);
    }
  };

  const handleConfirmRevoke = () => {
    setActionErrorMsg(null);
    const res = repository.revokePermit(trip.id, currentUser, revokeReason);
    if (!res.success) {
      setActionErrorMsg(res.error || 'Không thể thu hồi Giấy phép.');
      return;
    }
    setShowRevokeModal(false);
    setRevokeReason('');
    setActionSuccessMsg(`Đã THU HỒI Giấy phép số ${trip.orderNumber}. Biên phòng và Chủ tàu đã nhận cảnh báo.`);
  };

  const handleDownloadWordOrder = async () => {
    if (isPermitLocked) return;
    setActionErrorMsg(null);
    try {
      await downloadOrderWord(trip, vessel, permitOrderNumber, { omitIslandInfo: true });
      setActionSuccessMsg(
        `Đã xuất tệp Word (.docx) dự thảo Giấy phép số ${
          permitOrderNumber.trim() || trip.orderNumber || repository.getSuggestedNextPermitNumber(trip.departurePortId)
        } (chưa đóng dấu đỏ) để Chuyên viên trình ký trên phần mềm Office.`
      );
    } catch {
      setActionErrorMsg('Không thể xuất tệp Word (.docx). Vui lòng thử lại.');
    }
  };

  const handleDownloadPdfOrder = async () => {
    if (isPermitLocked) return;
    setActionErrorMsg(null);
    setIsExportingPdf(true);
    try {
      // Đợi phần tử #printable-order-a4 được mount vào DOM (khi xuất PDF trực tiếp mà chưa mở modal Xem dự thảo)
      let targetEl = document.getElementById('printable-order-a4');
      for (let attempt = 0; attempt < 30 && !targetEl; attempt += 1) {
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        targetEl = document.getElementById('printable-order-a4');
      }
      if (targetEl) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 120));
      }

      const resolvedPermitNo =
        permitOrderNumber.trim() ||
        trip.orderNumber ||
        repository.getSuggestedNextPermitNumber(trip.departurePortId);
      const safePermitNo = resolvedPermitNo.replace(/[\/\\\s]+/g, '_');
      const fileName = `Du_Thao_Giay_Phep_${safePermitNo || trip.tripNumber}.pdf`;
      const ok = await downloadOrderPdf('printable-order-a4', fileName);
      if (ok) {
        setActionSuccessMsg(
          `Đã xuất tệp PDF dự thảo Giấy phép số ${resolvedPermitNo} (chưa đóng dấu đỏ) để trình Office.`
        );
      } else {
        setActionErrorMsg('Không thể xuất PDF trực tiếp. Vui lòng dùng nút Xem dự thảo → In trực tiếp → Lưu PDF.');
      }
    } finally {
      setIsExportingPdf(false);
    }
  };

  const statusInfo = getStatusInfo(trip.status);
  const notice = trip.approvalNotice;
  const pi = trip.portInspection;
  const paxMismatch =
    pi?.actualPassengerCount !== undefined && pi.actualPassengerCount !== trip.passengerCount;
  const cargoMismatch =
    pi?.actualCargoTons !== undefined && Math.abs(pi.actualCargoTons - trip.cargoTons) > 0.01;
  const checklist8 = pi?.checklistItems || [];

  // Office upload delay check (>10p between officeApprovedAt and uploadedToSystemAt or now)
  const officeUploadMinutes = (() => {
    const rec = trip.officeSubmissionRecord;
    if (!rec?.officeApprovedAt) return null;
    const endMs = rec.uploadedToSystemAt
      ? new Date(rec.uploadedToSystemAt).getTime()
      : nowTick.getTime();
    return Math.max(0, Math.round(((endMs - new Date(rec.officeApprovedAt).getTime()) / 60000) * 10) / 10);
  })();

  return (
    <div className="w-full mx-auto space-y-3 transition-all duration-300">
      {/* HEADER BANNER SỞ XÂY DỰNG — GỌN GÀNG, LINH HOẠT */}
      <div className="bg-gradient-to-r from-[#065fd4] via-[#0c74e8] to-[#1a8df5] text-white px-4 py-3 sm:px-5 sm:py-3.5 rounded-2xl shadow-[0_10px_26px_-10px_rgba(10,92,212,0.36)] space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-white/15">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setViewMode('LIST')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 border border-white/25 text-white text-[11px] font-bold cursor-pointer transition"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Danh sách hồ sơ ({listSummary.actionableCount})</span>
            </button>
            <span className={`px-2.5 py-0.5 rounded-md text-[11px] font-extrabold border ${statusInfo.badgeBg} ${statusInfo.badgeText} ${statusInfo.badgeBorder}`}>
              {statusInfo.label}
            </span>
            {trip.orderNumber && (
              <span className="px-2 py-0.5 rounded-md bg-white/15 border border-white/25 text-[11px] font-mono font-bold text-[#fde68a]">
                GP: {trip.orderNumber}{trip.isPermitSuspended ? ' (ĐANG ĐÌNH CHỈ)' : ''}
              </span>
            )}
          </div>
          <span className="text-[11px] font-semibold text-blue-100 hidden sm:inline">
            Phòng ATGT — Sở Xây dựng Quảng Ngãi
          </span>
        </div>

        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
          <div className="space-y-1 min-w-0 flex-1">
            <h1 className="text-base sm:text-lg font-black text-white leading-snug">
              Hồ sơ {trip.tripNumber} — Tàu {trip.vesselName} ({trip.vesselRegNumber})
            </h1>
            <p className="text-[11.5px] text-blue-100 flex flex-wrap items-center gap-1.5 leading-snug">
              <MapPin className="w-3.5 h-3.5 text-[#fde68a] shrink-0" />
              <span>
                Tuyến {trip.routeName} • Rời {repository.getPortById(trip.departurePortId)?.name || trip.departurePortName} → Đến{' '}
                <strong className="text-white">{resolvePermitArrivalPort(trip, { omitIslandInfo: true })}</strong> • Dự kiến:{' '}
                <strong className="text-white tabular-nums">{formatDateTime(trip.scheduledDepartureTime)}</strong>
              </span>
            </p>
          </div>

          <div className="bg-white/95 rounded-xl p-1.5 w-full lg:w-[320px] xl:w-[360px] shrink-0 shadow-sm">
            <SearchableSelect
              value={selectedTripId}
              onChange={(val) => {
                const found = trips.find((item) => item.id === val);
                if (found) handleOpenProcessTrip(found);
                else setSelectedTripId(val);
              }}
              ariaLabel="Chuyển nhanh hồ sơ cần Sở xử lý"
              icon={<Calendar className="w-4 h-4 text-[#0d62e8]" />}
              searchPlaceholder="Tìm mã hồ sơ, tàu, số GP..."
              options={prioritizedQueue.map(({ trip: t, st }) => {
                const info = getStatusInfo(t.status);
                const highlight = ['CHO_SO_XU_LY', 'OFFICE_TRA_LAI', 'DA_DUYET', 'DANG_TRINH_OFFICE'].includes(st);
                return {
                  value: t.id,
                  label: `${t.tripNumber} - ${t.vesselName} (${info.label})`,
                  subLabel: `${t.vesselRegNumber} • ${t.routeName} • ${t.passengerCount} khách`,
                  badgeText: highlight ? info.label : undefined,
                  isHighlighted: highlight,
                  searchText: `${t.tripNumber} ${t.vesselName} ${t.vesselRegNumber} ${t.orderNumber || ''}`,
                };
              })}
            />
          </div>
        </div>
      </div>

      {/* ĐỒNG HỒ SỞ, PHÂN QUYỀN & THỜI TIẾT TUYẾN — FLEXBOX LINH HOẠT, TIẾT KIỆM CHIỀU CAO */}
      <div className="flex flex-wrap gap-2.5 text-xs">
        {deptClock && (
          <div
            className={`flex-1 min-w-[235px] px-3 py-2.5 rounded-xl border flex items-center justify-between gap-2.5 ${
              deptClock.isRed
                ? 'bg-rose-50 border-rose-300 text-rose-950'
                : deptClock.isAmber
                ? 'bg-amber-50 border-amber-300 text-amber-950'
                : 'bg-blue-50/70 border-blue-200 text-blue-950'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <Clock className="w-4 h-4 shrink-0" />
              <div className="min-w-0">
                <p className="font-black uppercase text-[10.5px] leading-tight">
                  Đồng hồ Sở (Định mức {adminConfig.deptProcessingSlaMinutes}p)
                </p>
                <p className="text-[11px] leading-snug mt-0.5 truncate">
                  Tổng: <strong className="tabular-nums">{formatMetric1(deptClock.rawMinutes)}p</strong> • Dừng:{' '}
                  <strong className="tabular-nums">{formatMetric1(deptClock.pausedMinutes)}p</strong>
                  {deptClock.isRed && (
                    <span className="ml-1 font-black text-rose-700">
                      • Quá +{deptClock.overdueMinutes}p
                    </span>
                  )}
                </p>
              </div>
            </div>
            <span className="text-base font-black tabular-nums shrink-0">
              {formatMetric1(deptClock.netMinutes)}/{adminConfig.deptProcessingSlaMinutes}p
            </span>
          </div>
        )}

        <div
          className={`flex-1 min-w-[235px] px-3 py-2.5 rounded-xl border flex items-center justify-between gap-2.5 ${
            shiftCheck.allowed
              ? 'bg-emerald-50/70 border-emerald-200 text-emerald-950'
              : 'bg-amber-50 border-amber-300 text-amber-950'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {shiftCheck.allowed ? (
              <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <Lock className="w-4 h-4 text-amber-700 shrink-0" />
            )}
            <div className="min-w-0">
              <p className="font-black uppercase text-[10.5px] leading-tight">Phân quyền xử lý</p>
              <p className="text-[11px] leading-snug mt-0.5 truncate">
                {!isOfficerOrAdmin
                  ? 'Chỉ đọc (Trưởng phòng/Lãnh đạo ký trên Office)'
                  : shiftCheck.allowed
                  ? `Hợp lệ${shiftCheck.shift ? ` • ${shiftCheck.shift.shiftName}` : ' • Được phép xử lý'}`
                  : shiftCheck.reason}
              </p>
            </div>
          </div>
        </div>

        <div
          className={`flex-1 min-w-[260px] px-3 py-2.5 rounded-xl border flex items-center justify-between gap-2.5 ${
            weather.isRouteSuspended
              ? 'bg-rose-50 border-rose-300 text-rose-950'
              : 'bg-emerald-50/70 border-emerald-200 text-emerald-950'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {weather.isRouteSuspended ? (
              <CloudRain className="w-4 h-4 text-rose-600 shrink-0" />
            ) : (
              <Sun className="w-4 h-4 text-emerald-600 shrink-0" />
            )}
            <div className="min-w-0">
              <p className="font-black uppercase text-[10.5px] leading-tight">Thời tiết tuyến</p>
              <p className="text-[11px] leading-snug mt-0.5 truncate">
                {weather.isRouteSuspended
                  ? `TẠM DỪNG: ${weather.suspensionReason || 'Thời tiết xấu'}`
                  : `Đang mở • Gió cấp ${weather.windForceBeaufort}, sóng ${weather.waveHeightMeters}m`}
              </p>
            </div>
          </div>
          {isOfficerOrAdmin && (
            <button
              type="button"
              onClick={handleToggleWeatherSuspension}
              disabled={!canEditDept}
              className={`px-2.5 py-1 rounded-lg font-bold text-[11px] shrink-0 cursor-pointer disabled:opacity-50 ${
                weather.isRouteSuspended
                  ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                  : 'bg-rose-600 hover:bg-rose-700 text-white'
              }`}
            >
              {weather.isRouteSuspended ? 'Mở lại tuyến' : 'Tạm dừng'}
            </button>
          )}
        </div>
      </div>

      {/* BANNERS PHẢN HỒI */}
      {actionErrorMsg && (
        <div className="px-3.5 py-2.5 bg-red-50 border border-red-300 rounded-xl flex items-center justify-between gap-2 text-xs font-bold text-red-950">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
            <span>{actionErrorMsg}</span>
          </div>
          <button type="button" onClick={() => setActionErrorMsg(null)} className="cursor-pointer px-1.5 shrink-0">
            ✕
          </button>
        </div>
      )}
      {actionSuccessMsg && (
        <div className="px-3.5 py-2.5 bg-emerald-50 border border-emerald-300 rounded-xl flex items-center justify-between gap-2 text-xs font-bold text-emerald-950">
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{actionSuccessMsg}</span>
          </div>
          <button type="button" onClick={() => setActionSuccessMsg(null)} className="cursor-pointer px-1.5 shrink-0">
            ✕
          </button>
        </div>
      )}

      {/* NỘI DUNG CHÍNH: BỐ CỤC 12 CỘT CÂN ĐỐI (7 TRÁI — 5 PHẢI), GỌN GÀNG, RÕ RÀNG */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-start text-xs">
        {/* CỘT TRÁI (7/12): ĐỐI CHIẾU HỒ SƠ CHỦ TÀU VS THÔNG BÁO BQL CẢNG + THỜI TIẾT R7 */}
        <div className="lg:col-span-7 space-y-3.5 min-w-0">
          {/* KHỐI 1: ĐỐI CHIẾU CHÉO CHỦ TÀU & THÔNG BÁO CHẤP THUẬN BQL CẢNG */}
          <section className="bg-white rounded-2xl border border-[#d4e4f7] shadow-[0_4px_16px_-8px_rgba(12,62,136,0.10)] overflow-hidden">
            <header className="px-3.5 py-2.5 bg-gradient-to-r from-[#e3f0ff] via-[#edf5ff] to-[#e5f3f8] border-b border-[#c5ddf8] flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-7 h-7 rounded-lg bg-[#cfe3ff] text-[#0c4a9c] flex items-center justify-center shrink-0">
                  <ClipboardCheck className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-xs sm:text-[13px] font-black text-[#082c61] uppercase leading-tight">
                    1. Đối chiếu hồ sơ Chủ tàu &amp; Thông báo BQL Cảng
                  </h2>
                  <p className="text-[11px] font-medium text-[#3b5a82] truncate">
                    {notice
                      ? `TB ${notice.noticeNumber} • ${formatDateTime(notice.issuedAt)} • ${notice.issuerName}`
                      : 'Chưa có Thông báo chấp thuận từ BQL Cảng'}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap gap-1">
                {(['GENERAL', 'CREW', 'PASSENGER', 'APPENDIX01'] as OfficialFormTab[]).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => handleOpenDocModal(tab)}
                    className="px-2 py-1 rounded-lg bg-white/95 hover:bg-white text-[#0c4a9c] border border-[#b9d4f7] font-bold text-[11px] cursor-pointer shadow-2xs transition whitespace-nowrap"
                  >
                    {tab === 'GENERAL'
                      ? 'Bản khai chung'
                      : tab === 'CREW'
                      ? 'DS Thuyền viên'
                      : tab === 'PASSENGER'
                      ? 'DS Hành khách'
                      : 'Phụ lục 01'}
                  </button>
                ))}
              </div>
            </header>

            <div className="p-3.5 space-y-3">
              <div className="overflow-x-auto border border-slate-200 rounded-xl">
                <table className="w-full text-left border-collapse">
                  <thead className="bg-slate-100 text-slate-700 font-bold uppercase text-[10px]">
                    <tr>
                      <th className="py-1.5 px-2.5 border-b">Chỉ tiêu đối chiếu</th>
                      <th className="py-1.5 px-2.5 border-b">Chủ tàu khai</th>
                      <th className="py-1.5 px-2.5 border-b">BQL Cảng kiểm thực tế</th>
                      <th className="py-1.5 px-2.5 border-b text-right">Kết quả</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 bg-white">
                    <tr className={paxMismatch ? 'bg-amber-50' : ''}>
                      <td className="py-1.5 px-2.5 font-bold whitespace-nowrap">Số hành khách</td>
                      <td className="py-1.5 px-2.5 tabular-nums">{trip.passengerCount} người</td>
                      <td className="py-1.5 px-2.5 tabular-nums font-bold">
                        {pi?.actualPassengerCount ?? '--'} người
                      </td>
                      <td className="py-1.5 px-2.5 text-right whitespace-nowrap">
                        {paxMismatch ? (
                          <span className="px-2 py-0.5 rounded bg-amber-200 text-amber-950 font-bold text-[10px]">
                            Chênh lệch
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold text-[10px]">
                            Khớp
                          </span>
                        )}
                      </td>
                    </tr>
                    <tr className={cargoMismatch ? 'bg-amber-50' : ''}>
                      <td className="py-1.5 px-2.5 font-bold whitespace-nowrap">Hàng hóa</td>
                      <td className="py-1.5 px-2.5 tabular-nums">{trip.cargoTons} tấn</td>
                      <td className="py-1.5 px-2.5 tabular-nums font-bold">
                        {pi?.actualCargoTons ?? '--'} tấn
                      </td>
                      <td className="py-1.5 px-2.5 text-right whitespace-nowrap">
                        {cargoMismatch ? (
                          <span className="px-2 py-0.5 rounded bg-amber-200 text-amber-950 font-bold text-[10px]">
                            Chênh lệch
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold text-[10px]">
                            Khớp
                          </span>
                        )}
                      </td>
                    </tr>
                    <tr>
                      <td className="py-1.5 px-2.5 font-bold whitespace-nowrap">Thuyền viên / Áo phao</td>
                      <td className="py-1.5 px-2.5 tabular-nums">
                        {trip.crewMembers.length} TV • {trip.actualLifeJacketsReported ?? '--'} áo phao
                      </td>
                      <td className="py-1.5 px-2.5 tabular-nums font-bold">
                        {pi?.crewOrDocChanged ? 'Đổi định biên' : 'Đúng DS'} •{' '}
                        {pi?.actualLifeJackets ?? '--'} áo phao
                      </td>
                      <td className="py-1.5 px-2.5 text-right whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded font-bold text-[10px] ${
                            pi?.crewOrDocChanged
                              ? 'bg-amber-200 text-amber-950'
                              : 'bg-emerald-100 text-emerald-800'
                          }`}
                        >
                          {pi?.crewOrDocChanged ? 'Đổi định biên' : 'Khớp'}
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <td className="py-1.5 px-2.5 font-bold whitespace-nowrap">Phí rời cảng (R11)</td>
                      <td className="py-1.5 px-2.5 font-mono">
                        {trip.feeTransactionCode ||
                          (trip.uploadedDocuments?.some((d) => d.category === 'FEE_RECEIPT')
                            ? 'Có biên lai ảnh'
                            : 'Chưa có')}
                      </td>
                      <td className="py-1.5 px-2.5">
                        {pi?.feeVerified ? 'BQL đã xác minh đủ phí' : 'Chưa xác minh'}
                      </td>
                      <td className="py-1.5 px-2.5 text-right whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded font-bold text-[10px] ${
                            pi?.feeVerified
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-rose-100 text-rose-800'
                          }`}
                        >
                          {pi?.feeVerified ? 'Đạt' : 'Chưa đạt'}
                        </span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {checklist8.length > 0 && (
                <div className="space-y-1.5">
                  <p className="font-bold text-slate-700 text-[10.5px] uppercase">
                    Kết quả 8 nhóm kiểm tra của BQL Cảng:
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {checklist8.map((it) => (
                      <div
                        key={it.itemId || it.groupCode}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-between gap-2"
                      >
                        <span className="font-semibold text-slate-800 truncate">{it.label}</span>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-black shrink-0 ${
                            it.status === 'DAT'
                              ? 'bg-emerald-100 text-emerald-800'
                              : it.status === 'KHONG_DAT'
                              ? 'bg-rose-100 text-rose-800'
                              : 'bg-slate-200 text-slate-700'
                          }`}
                        >
                          {it.status === 'DAT' ? 'Đạt' : it.status === 'KHONG_DAT' ? 'Không đạt' : 'K.Á.D'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* KHỐI 2: KIỂM TRA THỜI TIẾT TẠI THỜI ĐIỂM CẤP PHÉP (R7 — TỰ ĐỘNG THỜI GIAN THỰC, CHỈ ĐỌC) */}
          {(() => {
            const wxRec = trip.weatherCheckRecord;
            const maxWind = vessel?.maxWindForce ?? 6;
            const maxWave = vessel?.maxWaveHeight ?? 2.0;
            const displayWind = wxRec ? wxRec.windForceBeaufort : weather.windForceBeaufort;
            const displayWave = wxRec ? wxRec.waveHeightMeters : weather.waveHeightMeters;
            const displayVis = wxRec ? (wxRec.visibilityKm ?? 10) : (weather.visibilityKm ?? 10);
            const displayNote = wxRec
              ? wxRec.forecastNote || 'Dữ liệu khí tượng thời gian thực tuyến Lý Sơn.'
              : weather.forecastNext24h ||
                `Khu vực biển Lý Sơn gió cấp ${weather.windForceBeaufort}, sóng ${weather.waveHeightMeters}m.`;
            const displaySafe = wxRec
              ? Boolean(wxRec.isSafe ?? wxRec.conclusion === 'AN_TOAN')
              : !weather.isRouteSuspended && displayWind <= maxWind && displayWave <= maxWave;
            const displayTime = wxRec ? formatDateTime(wxRec.checkedAt) : formatDateTime(nowTick.toISOString());
            const displayActor = wxRec ? wxRec.checkedByName : currentUser.fullName;

            return (
              <section className="bg-white rounded-2xl border border-[#cde3ea] shadow-[0_4px_16px_-8px_rgba(12,62,136,0.10)] overflow-hidden">
                <header className="px-3.5 py-2.5 bg-gradient-to-r from-[#dff4f5] via-[#eaf8f9] to-[#e4f0ff] border-b border-[#bedfe5] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="w-7 h-7 rounded-lg bg-[#c2eaf0] text-[#0b5c6e] flex items-center justify-center shrink-0">
                      <CloudRain className="w-4 h-4 shrink-0" />
                    </div>
                    <div className="min-w-0">
                      <h2 className="text-xs sm:text-[13px] font-black text-[#083344] uppercase leading-tight">
                        2. Kiểm tra thời tiết khi xét cấp phép (R7)
                      </h2>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-[#2c5263] tabular-nums">
                        <span className="inline-flex items-center gap-1 font-semibold text-[#0f3d4d]">
                          <UserCheck className="w-3 h-3 text-[#0b7285] shrink-0" />
                          <strong>{displayActor}</strong>
                        </span>
                        <span aria-hidden="true" className="text-[#8cb5c2]">·</span>
                        <span className="inline-flex items-center gap-1 font-semibold text-[#0f3d4d]">
                          <Clock className="w-3 h-3 text-[#0b7285] shrink-0" />
                          <strong>{displayTime}</strong>
                        </span>
                      </div>
                    </div>
                  </div>
                  <span
                    className={`px-2.5 py-0.5 rounded-md text-[11px] font-black shrink-0 border ${
                      displaySafe
                        ? 'bg-emerald-100/95 text-emerald-900 border-emerald-200'
                        : 'bg-rose-100/95 text-rose-900 border-rose-200'
                    }`}
                  >
                    {displaySafe ? '✓ Đạt an toàn' : '✕ Không đạt'}
                  </span>
                </header>

                <div className="p-3.5 space-y-2.5">
                  <div className="px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-700">
                    <span className="inline-flex items-center gap-1.5 font-semibold">
                      <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                      {wxRec
                        ? 'Ghi nhận tự động thời gian thực (đã khóa).'
                        : 'Dữ liệu khí tượng tự động thời gian thực (chỉ đọc).'}
                    </span>
                    <span className="text-slate-600 font-semibold tabular-nums">
                      Ngưỡng tàu: Gió ≤ c.{maxWind} · Sóng ≤ {maxWave}m
                    </span>
                  </div>

                  {/* 3 thông số khí tượng — flexbox linh hoạt */}
                  <div className="flex flex-wrap gap-2 tabular-nums">
                    <div className="flex-1 min-w-[140px] px-3 py-2 rounded-xl bg-slate-50/80 border border-slate-200">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[10.5px] font-semibold text-slate-500 flex items-center gap-1">
                          <Wind className="w-3.5 h-3.5 text-blue-600" />
                          Cấp gió
                        </span>
                        <span className="text-sm font-black text-[#07244d]">Cấp {displayWind}</span>
                      </div>
                      <p className="text-[10px] text-slate-500 mt-0.5">
                        Hướng: {weather.windDirection || 'Đông Bắc'}
                      </p>
                    </div>
                    <div className="flex-1 min-w-[140px] px-3 py-2 rounded-xl bg-slate-50/80 border border-slate-200">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[10.5px] font-semibold text-slate-500 flex items-center gap-1">
                          <Waves className="w-3.5 h-3.5 text-blue-600" />
                          Độ cao sóng
                        </span>
                        <span className="text-sm font-black text-[#07244d]">{displayWave} m</span>
                      </div>
                      <p className="text-[10px] text-slate-500 mt-0.5">
                        Giới hạn: ≤ {maxWave}m
                      </p>
                    </div>
                    <div className="flex-1 min-w-[140px] px-3 py-2 rounded-xl bg-slate-50/80 border border-slate-200">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[10.5px] font-semibold text-slate-500 flex items-center gap-1">
                          <Compass className="w-3.5 h-3.5 text-blue-600" />
                          Tầm nhìn xa
                        </span>
                        <span className="text-sm font-black text-[#07244d]">{displayVis} km</span>
                      </div>
                      <p className="text-[10px] text-slate-500 mt-0.5 truncate">
                        {wxRec?.area || weather.area || 'Tuyến Đảo Lớn – Đảo Bé'}
                      </p>
                    </div>
                  </div>

                  {/* Nhận định / Dự báo chỉ đọc */}
                  <div className="px-3 py-2 rounded-xl bg-slate-50/80 border border-slate-200 text-[11.5px] text-slate-800 leading-snug">
                    <span className="font-bold text-slate-600">Dự báo 24h: </span>
                    <span>{displayNote}</span>
                  </div>
                </div>
              </section>
            );
          })()}
        </div>

        {/* CỘT PHẢI (5/12): HÀNH ĐỘNG CHUYÊN VIÊN & QUY TRÌNH OFFICE */}
        <div className="lg:col-span-5 space-y-3.5 min-w-0">
          {/* 3A: XÁC ĐỊNH BÊN SAI (CẢNG HAY CHỦ TÀU) & TRẢ HỒ SƠ KHÔNG ĐẠT */}
          <section className="bg-white rounded-2xl border border-[#f5d8a8] shadow-[0_4px_16px_-8px_rgba(180,83,9,0.10)] overflow-hidden">
            <header className="px-3.5 py-2.5 bg-gradient-to-r from-[#fff3dc] via-[#fff7e8] to-[#ffefe0] border-b border-[#f5d8a8] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-7 h-7 rounded-lg bg-[#fde0a3] text-[#9a3412] flex items-center justify-center shrink-0">
                  <RotateCcw className="w-3.5 h-3.5" />
                </div>
                <h3 className="text-xs font-black text-[#7c2d12] uppercase leading-tight">
                  3A. Hồ sơ không đạt — Trả về bên sai
                </h3>
              </div>
              {isPermitLocked && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 border border-slate-300 text-[10px] font-bold shrink-0">
                  <Lock className="w-3 h-3" />
                  Đã khóa
                </span>
              )}
            </header>
            <div className="p-3.5 space-y-2.5">
              {isPermitLocked ? (
                <p className="text-[11px] text-slate-600 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span>Hồ sơ đã cấp phép — chức năng trả hồ sơ không khả dụng.</span>
                </p>
              ) : (
                <>
                  <p className="text-[11px] text-slate-600 leading-snug">
                    Xác định nguyên nhân sai do <strong>BQL Cảng</strong> hay <strong>Chủ tàu</strong> để trả về đúng nơi khắc phục.
                  </p>

                  {/* Gợi ý nhanh các điểm chênh lệch phát hiện tự động */}
                  {(paxMismatch || cargoMismatch || (pi && pi.feeVerified === false) || pi?.conclusion === 'INELIGIBLE') && (
                    <div className="p-2 bg-amber-50 border border-amber-200 rounded-xl text-[11px] text-amber-950 space-y-0.5">
                      <p className="font-black flex items-center gap-1 text-amber-900">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        Điểm cần đối chiếu lại:
                      </p>
                      {paxMismatch && (
                        <p>• Lệch hành khách: Chủ tàu {trip.passengerCount} — BQL kiểm {pi?.actualPassengerCount}.</p>
                      )}
                      {cargoMismatch && (
                        <p>• Lệch hàng hóa: Chủ tàu {trip.cargoTons}T — BQL kiểm {pi?.actualCargoTons}T.</p>
                      )}
                      {pi && pi.feeVerified === false && (
                        <p>• Phí rời cảng (R11) chưa được BQL Cảng xác minh đủ.</p>
                      )}
                    </div>
                  )}

                  {/* Trạng thái đang trả về bên sai */}
                  {(canonicalStatus === 'TRA_BQL_CANG' || canonicalStatus === 'TRA_CHU_TAU') && trip.lastReturnInfo && (
                    <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-xl text-[11px] text-rose-950 space-y-0.5">
                      <p className="font-black uppercase text-rose-900">
                        {canonicalStatus === 'TRA_BQL_CANG'
                          ? 'Đang chờ BQL Cảng khắc phục (TRA_BQL_CANG)'
                          : 'Đang chờ Chủ tàu sửa & nộp lại (TRA_CHU_TAU)'}
                      </p>
                      <p>
                        Lý do: <strong>{trip.lastReturnInfo.lyDo}</strong>
                        {trip.lastReturnInfo.phamVi ? ` • ${getReturnScopeLabel(trip.lastReturnInfo.phamVi)}` : ''}
                      </p>
                      <p className="text-rose-700 font-semibold">
                        Đồng hồ SLA Sở đang tạm dừng cho đến khi gửi lại.
                      </p>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={
                        !canEditDept ||
                        !['DA_CHAP_THUAN', 'CHO_SO_XU_LY', 'DA_DUYET', 'OFFICE_TRA_LAI', 'TAM_DUNG_THOI_TIET'].includes(
                          canonicalStatus || ''
                        )
                      }
                      onClick={() => openReturnFaultModal('BQL_CANG')}
                      className="py-2 px-2.5 bg-orange-50 hover:bg-orange-100 disabled:opacity-50 text-orange-950 border border-orange-300 rounded-xl font-black cursor-pointer text-left transition"
                    >
                      <span className="block text-[11px]">Sai do Cảng → Trả BQL</span>
                      <span className="block text-[10px] font-medium text-orange-700 mt-0.5">
                        Sai Phụ lục 01 / Thông báo
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={
                        !canEditDept ||
                        !['DA_CHAP_THUAN', 'CHO_SO_XU_LY', 'DA_DUYET', 'OFFICE_TRA_LAI', 'TAM_DUNG_THOI_TIET'].includes(
                          canonicalStatus || ''
                        )
                      }
                      onClick={() => openReturnFaultModal('CHU_TAU')}
                      className="py-2 px-2.5 bg-amber-50 hover:bg-amber-100 disabled:opacity-50 text-amber-950 border border-amber-300 rounded-xl font-black cursor-pointer text-left transition"
                    >
                      <span className="block text-[11px]">Sai do Chủ tàu → Trả Chủ tàu</span>
                      <span className="block text-[10px] font-medium text-amber-700 mt-0.5">
                        Sai khai báo / DS / chứng từ
                      </span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </section>

          {/* 3B: DUYỆT DỰ THẢO & TRÌNH OFFICE (KHÓA HOÀN TOÀN SAU KHI CẤP PHÉP & TẢI GIẤY PHÉP LÊN HỆ THỐNG) */}
          <section
            className={`bg-white rounded-2xl border shadow-[0_4px_16px_-8px_rgba(37,99,235,0.10)] overflow-hidden ${
              isPermitLocked ? 'border-slate-300' : 'border-[#cddbfa]'
            }`}
          >
            <header
              className={`px-3.5 py-2.5 border-b flex items-center justify-between gap-2 ${
                isPermitLocked
                  ? 'bg-slate-100 border-slate-200'
                  : 'bg-gradient-to-r from-[#e8eeff] via-[#f0f4ff] to-[#e6f0ff] border-[#c9d7fa]'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <div
                  className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${
                    isPermitLocked
                      ? 'bg-slate-200 text-slate-600'
                      : 'bg-[#cfdcfb] text-[#2845a8]'
                  }`}
                >
                  {isPermitLocked ? <Lock className="w-3.5 h-3.5" /> : <FileText className="w-3.5 h-3.5" />}
                </div>
                <h3
                  className={`text-xs font-black uppercase leading-tight ${
                    isPermitLocked ? 'text-slate-700' : 'text-[#1e3275]'
                  }`}
                >
                  3B. Duyệt dự thảo &amp; Trình ký trên Office
                </h3>
              </div>
              {isPermitLocked && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800 border border-emerald-200 text-[10px] font-extrabold shrink-0">
                  <Lock className="w-3 h-3" />
                  Đã khóa sau cấp phép
                </span>
              )}
            </header>

            <div className="p-3.5 space-y-2.5">
              {isPermitLocked ? (
                <div className="space-y-2">
                  <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-[11px] text-slate-700 space-y-1.5">
                    <p className="font-bold text-slate-800 flex items-center gap-1.5">
                      <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                      <span>
                        Hồ sơ đã cấp phép và tải Giấy phép lên hệ thống — các chức năng Duyệt dự thảo &amp; Trình ký Office đã bị khóa.
                      </span>
                    </p>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 border-t border-slate-200/80 text-[11px]">
                      <span>
                        Số GP: <strong className="font-mono text-slate-900">{trip.orderNumber || permitOrderNumber || '--'}</strong>
                      </span>
                      {officeDocRef && (
                        <span>
                          Mã Office: <strong className="font-mono text-slate-900">{officeDocRef}</strong>
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      disabled
                      className="flex-1 min-w-[115px] py-1.5 px-2.5 bg-slate-100 text-slate-400 border border-slate-200 rounded-lg font-bold flex items-center justify-center gap-1 text-[11px] cursor-not-allowed"
                    >
                      <Lock className="w-3 h-3" />
                      Duyệt dự thảo
                    </button>
                    <button
                      type="button"
                      disabled
                      className="flex-1 min-w-[95px] py-1.5 px-2 bg-slate-100 text-slate-400 border border-slate-200 rounded-lg font-bold flex items-center justify-center gap-1 text-[11px] cursor-not-allowed"
                    >
                      <Eye className="w-3 h-3" />
                      Xem / Xuất
                    </button>
                    <button
                      type="button"
                      disabled
                      className="flex-1 min-w-[115px] py-1.5 px-2.5 bg-slate-100 text-slate-400 border border-slate-200 rounded-lg font-bold flex items-center justify-center gap-1 text-[11px] cursor-not-allowed"
                    >
                      <Send className="w-3 h-3" />
                      Trình ký Office
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <p className="text-[11px] text-slate-500 leading-snug">
                    Trưởng phòng &amp; Lãnh đạo Sở ký trên phần mềm Office. Bản xuất trình ký KHÔNG có dấu đỏ.
                  </p>

                  {/* Số Giấy phép trên bản dự thảo */}
                  <div className="p-2.5 bg-slate-50/90 border border-[#d6e4f5] rounded-xl space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <label className="font-bold text-[#0c2d5c] text-[11px]">
                        Giấy phép số (dự thảo):
                      </label>
                      {canEditPermitDraft && (
                        <div className="flex flex-wrap items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleUseAutoPermitNumber(false)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md cursor-pointer"
                            title="Gán số Giấy phép tự động theo cấu hình hiện tại"
                          >
                            <Sparkles className="w-3 h-3" />
                            Lấy số tự động
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const latest = repository.getPermitNumberingConfig();
                              setCfgNextSeq(latest.nextSequence);
                              setCfgSeqPadding(latest.seqPadding);
                              setCfgPattern(latest.pattern);
                              setAutoIncrementPermitNext(latest.autoIncrement);
                              setShowDraftPermitNumberConfig((prev) => !prev);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 rounded-md cursor-pointer"
                          >
                            <SlidersHorizontal className="w-3 h-3" />
                            {showDraftPermitNumberConfig ? 'Đóng' : 'Thiết lập'}
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={permitOrderNumber}
                        disabled={!canEditPermitDraft}
                        onChange={(e) => setPermitOrderNumber(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && canEditPermitDraft) {
                            handleSaveDraftOrderNumber(undefined, false);
                          }
                        }}
                        placeholder={repository.getSuggestedNextPermitNumber(trip.departurePortId)}
                        className="flex-1 min-w-0 px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white font-mono font-bold text-slate-900 disabled:bg-slate-100 disabled:text-slate-700"
                      />
                      {canEditPermitDraft && (
                        <button
                          type="button"
                          onClick={() => handleSaveDraftOrderNumber(undefined, false)}
                          className="px-2.5 py-1.5 bg-[#0d62e8] hover:bg-[#0a52c4] text-white rounded-lg font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer shrink-0 whitespace-nowrap"
                          title="Lưu Số Giấy phép vào bản dự thảo"
                        >
                          <Check className="w-3.5 h-3.5" />
                          Lưu số
                        </button>
                      )}
                    </div>

                    {showDraftPermitNumberConfig && canEditPermitDraft && (
                      <div className="p-2.5 bg-blue-50/80 border border-blue-200 rounded-xl space-y-2 text-[11px]">
                        <p className="font-extrabold text-blue-950 uppercase text-[10px]">
                          Thiết lập đánh số Giấy phép tự động
                        </p>
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="text-[10px] font-semibold text-slate-600">Mẫu nhanh:</span>
                          {['{seq}/GP-SXD', '{seq}/{year}/GP-SXD', '{seq}/{year}/{route}'].map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => setCfgPattern(preset)}
                              className={`px-2 py-0.5 rounded border font-mono text-[10px] font-bold cursor-pointer ${
                                cfgPattern === preset
                                  ? 'bg-blue-600 text-white border-blue-600'
                                  : 'bg-white text-blue-800 border-blue-200 hover:bg-blue-100'
                              }`}
                            >
                              {preset}
                            </button>
                          ))}
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block font-bold text-slate-700 mb-0.5 text-[10px]">
                              Số thứ tự kế tiếp
                            </label>
                            <input
                              type="number"
                              min={1}
                              value={cfgNextSeq}
                              onChange={(e) => setCfgNextSeq(Math.max(1, Number(e.target.value) || 1))}
                              className="w-full px-2 py-1 border border-slate-300 rounded-lg bg-white font-mono font-bold"
                            />
                          </div>
                          <div>
                            <label className="block font-bold text-slate-700 mb-0.5 text-[10px]">
                              Số chữ số đệm (1 = 59, 3 = 059)
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={6}
                              value={cfgSeqPadding}
                              onChange={(e) =>
                                setCfgSeqPadding(Math.min(6, Math.max(1, Number(e.target.value) || 1)))
                              }
                              className="w-full px-2 py-1 border border-slate-300 rounded-lg bg-white font-mono font-bold"
                            />
                          </div>
                        </div>
                        <div>
                          <label className="block font-bold text-slate-700 mb-0.5 text-[10px]">
                            Mẫu số (<code className="font-mono">{'{seq}'}</code>,{' '}
                            <code className="font-mono">{'{year}'}</code>,{' '}
                            <code className="font-mono">{'{route}'}</code>)
                          </label>
                          <input
                            type="text"
                            value={cfgPattern}
                            onChange={(e) => setCfgPattern(e.target.value)}
                            placeholder="{seq}/GP-SXD"
                            className="w-full px-2 py-1 border border-slate-300 rounded-lg bg-white font-mono font-bold"
                          />
                        </div>
                        <label className="flex items-center gap-1.5 text-[10px] text-slate-700 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={autoIncrementPermitNext}
                            onChange={(e) => setAutoIncrementPermitNext(e.target.checked)}
                            className="w-3.5 h-3.5 accent-blue-600 cursor-pointer"
                          />
                          <span>Tự động tăng số thứ tự sau mỗi lần phát hành Giấy phép</span>
                        </label>
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                          <span className="text-[10px] text-blue-900">
                            Xem trước:{' '}
                            <strong className="font-mono">
                              {repository.formatPermitNumber(cfgNextSeq, trip.departurePortId, {
                                seqPadding: cfgSeqPadding,
                                pattern: cfgPattern,
                              })}
                            </strong>
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              handleApplyAutoNumberingConfig(
                                () => setShowDraftPermitNumberConfig(false),
                                false
                              )
                            }
                            className="px-3 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-bold cursor-pointer"
                          >
                            Áp dụng vào dự thảo
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={
                      !canEditDept ||
                      !['CHO_SO_XU_LY', 'OFFICE_TRA_LAI'].includes(canonicalStatus || '')
                    }
                    onClick={handleApproveDraft}
                    className="w-full py-2 px-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-xl font-black flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    Duyệt dự thảo Giấy phép
                  </button>

                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setDraftModalNotice(null);
                        setShowModalPermitNumberConfig(false);
                        setShowDraftOrderModal(true);
                      }}
                      className="flex-1 min-w-[92px] py-1.5 px-2 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-xl font-bold flex items-center justify-center gap-1 cursor-pointer text-[11px]"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      Xem dự thảo
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDownloadWordOrder()}
                      className="flex-1 min-w-[92px] py-1.5 px-2 bg-indigo-50 hover:bg-indigo-100 text-indigo-800 border border-indigo-200 rounded-xl font-bold flex items-center justify-center gap-1 cursor-pointer text-[11px]"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Xuất Word (.docx)
                    </button>
                    <button
                      type="button"
                      disabled={isExportingPdf}
                      onClick={handleDownloadPdfOrder}
                      className="flex-1 min-w-[92px] py-1.5 px-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 rounded-xl font-bold flex items-center justify-center gap-1 cursor-pointer text-[11px]"
                    >
                      <FileDown className="w-3.5 h-3.5" />
                      {isExportingPdf ? 'Đang xuất...' : 'Xuất PDF'}
                    </button>
                  </div>

                  <div className="pt-2 border-t border-slate-200 space-y-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <label className="font-bold text-slate-700 text-[11px] shrink-0">
                        Mã văn bản Office:
                      </label>
                      <input
                        type="text"
                        value={officeDocRef}
                        disabled={!canEditPermitDraft}
                        onChange={(e) => setOfficeDocRef(e.target.value)}
                        placeholder="VD: VB-2026-8812"
                        className="flex-1 min-w-[140px] px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono disabled:bg-slate-100 disabled:text-slate-600"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        disabled={
                          !canEditDept ||
                          !['DA_DUYET', 'OFFICE_TRA_LAI'].includes(canonicalStatus || '')
                        }
                        onClick={handleMarkSubmittedOffice}
                        className="py-2 px-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-xl font-bold flex items-center justify-center gap-1.5 cursor-pointer text-[11px]"
                      >
                        <Send className="w-3.5 h-3.5 shrink-0" />
                        <span>Đánh dấu Đã trình Office</span>
                      </button>
                      <button
                        type="button"
                        disabled={!canEditDept || canonicalStatus !== 'DANG_TRINH_OFFICE'}
                        onClick={() => setShowOfficeReturnModal(true)}
                        className="py-2 px-2.5 bg-rose-50 hover:bg-rose-100 disabled:opacity-50 text-rose-900 border border-rose-300 rounded-xl font-bold flex items-center justify-center gap-1.5 cursor-pointer text-[11px]"
                      >
                        <FileWarning className="w-3.5 h-3.5 shrink-0" />
                        <span>Office trả lại</span>
                      </button>
                    </div>
                  </div>
                </>
              )}

              {trip.officeSubmissionRecord?.returns && trip.officeSubmissionRecord.returns.length > 0 && (
                <div className="p-2 bg-rose-50 border border-rose-200 rounded-xl space-y-0.5">
                  <p className="font-bold text-rose-900 text-[11px]">
                    Lịch sử Office trả lại ({trip.officeSubmissionRecord.returns.length} lần):
                  </p>
                  {trip.officeSubmissionRecord.returns.map((ret, idx) => (
                    <p key={idx} className="text-[11px] text-rose-800">
                      • [{ret.nhomLoi === 'loi_xu_ly' ? 'Lỗi xử lý' : 'Lỗi hồ sơ'}] {ret.returnerRole}: {ret.reason}
                    </p>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* 3C: TẢI GIẤY PHÉP ĐÃ KÝ SỐ TỪ OFFICE LÊN APP */}
          <section
            className={`bg-white rounded-2xl overflow-hidden transition-all duration-200 ${
              currentUser.role === 'OFFICER'
                ? 'relative z-10 border-2 border-emerald-500/80 shadow-[0_20px_42px_-6px_rgba(4,120,87,0.38),0_10px_20px_-4px_rgba(5,150,105,0.28),0_0_0_2px_rgba(16,185,129,0.30)] hover:-translate-y-0.5 hover:shadow-[0_26px_50px_-6px_rgba(4,120,87,0.46),0_12px_24px_-4px_rgba(5,150,105,0.34),0_0_0_2px_rgba(16,185,129,0.45)]'
                : 'border border-[#bfe8d6] shadow-[0_4px_16px_-8px_rgba(5,150,105,0.10)]'
            }`}
          >
            <header className="px-3.5 py-2.5 bg-gradient-to-r from-[#dff7ec] via-[#eafaf3] to-[#e2f5f1] border-b border-[#b7e6d1] flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-7 h-7 rounded-lg bg-[#b9edd6] text-[#066045] flex items-center justify-center shrink-0">
                  <UploadCloud className="w-3.5 h-3.5" />
                </div>
                <h3 className="text-xs font-black text-[#064e3b] uppercase leading-tight">
                  3C. Tải Giấy phép có dấu đỏ từ Office lên app
                </h3>
              </div>
              {officeUploadMinutes !== null && (
                <span
                  className={`px-2 py-0.5 rounded-md text-[10px] font-bold tabular-nums border ${
                    officeUploadMinutes > adminConfig.officeUploadSlaMinutes
                      ? 'bg-rose-100 text-rose-800 border-rose-200'
                      : 'bg-white/90 text-emerald-800 border-emerald-200'
                  }`}
                >
                  {officeUploadMinutes > adminConfig.officeUploadSlaMinutes
                    ? `Quá +${roundOverdueMinutes(
                        officeUploadMinutes - adminConfig.officeUploadSlaMinutes
                      )}p (${formatMetric1(officeUploadMinutes)}/${adminConfig.officeUploadSlaMinutes}p)`
                    : `Tải: ${formatMetric1(officeUploadMinutes)}/${adminConfig.officeUploadSlaMinutes}p`}
                </span>
              )}
            </header>

            <div className="p-3.5 space-y-2.5">
              {isPermitLocked ? (
                <div className="space-y-2.5">
                  <div className="p-3 bg-emerald-50 border border-emerald-300 rounded-xl text-[11px] text-emerald-950 space-y-2">
                    <div className="flex items-start gap-2">
                      <Lock className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                      <div className="min-w-0">
                        <p className="font-extrabold text-emerald-950 leading-snug">
                          Giấy phép đã phát hành — Thông tin đã khóa cố định
                        </p>
                        <p className="text-emerald-800 mt-0.5 leading-snug">
                          Đã tự động lưu Server và đồng bộ đến Chủ tàu, BQL Cảng, Lãnh đạo Sở và Biên phòng.
                        </p>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1 pt-2 border-t border-emerald-200/80 text-[11px]">
                      <p>
                        <span className="text-emerald-800">Số GP:</span>{' '}
                        <strong className="font-mono text-emerald-950">{trip.orderNumber || '--'}</strong>
                      </p>
                      <p>
                        <span className="text-emerald-800">Người ký:</span>{' '}
                        <strong className="text-emerald-950">{trip.approvedByName || '--'}</strong>
                      </p>
                      <p>
                        <span className="text-emerald-800">Ký lúc:</span>{' '}
                        <strong className="font-mono tabular-nums text-emerald-950">
                          {trip.issuedAt ? formatDateTime(trip.issuedAt) : '--'}
                        </strong>
                      </p>
                      <p>
                        <span className="text-emerald-800">Hiệu lực đến:</span>{' '}
                        <strong className="font-mono tabular-nums text-emerald-950">
                          {trip.orderValidUntil ? formatDateTime(trip.orderValidUntil) : '--'}
                        </strong>
                      </p>
                      <p className="sm:col-span-2 truncate">
                        <span className="text-emerald-800">Tệp phát hành:</span>{' '}
                        <strong className="font-mono text-emerald-950">
                          {trip.issuedPdfName || trip.officeSubmissionRecord?.issuedPdfName || 'Giấy phép điện tử'}
                        </strong>
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      <button
                        type="button"
                        onClick={() => setShowIssuedPermitModal(true)}
                        className="flex-1 min-w-[140px] py-2 px-3 bg-emerald-700 hover:bg-emerald-800 text-white rounded-xl font-extrabold flex items-center justify-center gap-1.5 cursor-pointer shadow-xs"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>Xem Giấy phép</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void downloadResolvedPermitFile(trip)}
                        className="py-2 px-3 bg-white hover:bg-emerald-100 text-emerald-900 border border-emerald-300 rounded-xl font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Tải PDF</span>
                      </button>
                    </div>
                  </div>

                  {canonicalStatus === 'TAM_GIU_BIEN_PHONG' && (
                    <div className="p-2.5 bg-rose-50 border border-rose-300 rounded-xl text-[11px] text-rose-950 space-y-1">
                      <p className="font-extrabold text-rose-900">
                        Biên phòng đang TẠM GIỮ — QR báo “Tạm đình chỉ”
                      </p>
                      {trip.bpDepartureControl?.anomalyDescription && (
                        <p>
                          <strong>Bất thường:</strong> {trip.bpDepartureControl.anomalyDescription}
                          {trip.bpDepartureControl.soBienBanNgoai
                            ? ` (BB: ${trip.bpDepartureControl.soBienBanNgoai})`
                            : ''}
                        </p>
                      )}
                      <p className="text-rose-800">
                        Nếu Biên phòng không gỡ được tạm giữ, Chuyên viên thực hiện <strong>Thu hồi Giấy phép</strong> bên dưới.
                      </p>
                    </div>
                  )}

                  {['DA_CAP_PHEP', 'TAM_GIU_BIEN_PHONG'].includes(canonicalStatus || '') && canEditDept && (
                    <button
                      type="button"
                      onClick={() => setShowRevokeModal(true)}
                      className="w-full py-2 px-3 bg-rose-600 hover:bg-rose-700 text-white rounded-xl font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Ban className="w-4 h-4" />
                      {canonicalStatus === 'TAM_GIU_BIEN_PHONG'
                        ? 'Thu hồi Giấy phép (không gỡ được tạm giữ)'
                        : 'Thu hồi Giấy phép (THU_HOI)'}
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <div className="space-y-2">
                    {(() => {
                      const duplicatePermitTrip = repository.findDuplicatePermitTrip(
                        permitOrderNumber,
                        trip.id
                      );
                      const nextPermitPreview = repository.previewNextPermitNumberAfter(
                        permitOrderNumber,
                        trip.departurePortId,
                        autoIncrementPermitNext
                      );
                      return (
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-1">
                            <label className="block font-bold text-slate-700 text-[11px]">
                              Số Giấy phép (*):
                            </label>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => {
                                  const nextNum = repository.getSuggestedNextPermitNumber(
                                    trip.departurePortId
                                  );
                                  setPermitOrderNumber(nextNum);
                                  setActionErrorMsg(null);
                                }}
                                className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md cursor-pointer"
                                title="Lấy lại số Giấy phép tự động theo bộ đếm hiện tại"
                              >
                                <Sparkles className="w-3 h-3" />
                                Tự động
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const latest = repository.getPermitNumberingConfig();
                                  setCfgNextSeq(latest.nextSequence);
                                  setCfgSeqPadding(latest.seqPadding);
                                  setCfgPattern(latest.pattern);
                                  setShowPermitNumberConfig((prev) => !prev);
                                }}
                                className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-md cursor-pointer"
                              >
                                <SlidersHorizontal className="w-3 h-3" />
                                {showPermitNumberConfig ? 'Đóng' : 'Tùy chỉnh'}
                              </button>
                            </div>
                          </div>

                          <input
                            type="text"
                            value={permitOrderNumber}
                            onChange={(e) => setPermitOrderNumber(e.target.value)}
                            placeholder={repository.getSuggestedNextPermitNumber(trip.departurePortId)}
                            className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono font-bold text-slate-900"
                          />

                          {duplicatePermitTrip && (
                            <div className="p-2 bg-amber-50 border border-amber-300 rounded-lg text-[11px] text-amber-900 flex items-start gap-1.5">
                              <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                              <span>
                                Số <strong>{permitOrderNumber.trim()}</strong> đã dùng cho{' '}
                                <strong>{duplicatePermitTrip.tripNumber}</strong> ({duplicatePermitTrip.vesselName}).
                              </span>
                            </div>
                          )}

                          <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
                            <label className="flex items-center gap-1.5 cursor-pointer text-[10.5px] text-slate-800">
                              <input
                                type="checkbox"
                                checked={autoIncrementPermitNext}
                                onChange={(e) => {
                                  const nextChecked = e.target.checked;
                                  setAutoIncrementPermitNext(nextChecked);
                                  repository.savePermitNumberingConfig({ autoIncrement: nextChecked });
                                }}
                                className="w-3.5 h-3.5 accent-blue-600 cursor-pointer shrink-0"
                              />
                              <span className="font-semibold">Tự động tăng số kỳ sau</span>
                              <span className="ml-auto font-mono font-extrabold text-blue-800 bg-blue-50 px-1.5 py-0.5 rounded border border-blue-200 text-[10px]">
                                {nextPermitPreview.nextFormatted}
                              </span>
                            </label>
                          </div>

                          {showPermitNumberConfig && (
                            <div className="p-2.5 bg-blue-50/70 border border-blue-200 rounded-xl space-y-2 text-[11px]">
                              <p className="font-extrabold text-blue-950 uppercase text-[10px]">
                                Thiết lập bộ đếm &amp; mẫu số Giấy phép
                              </p>
                              <div className="grid grid-cols-2 gap-2">
                                <div>
                                  <label className="block font-bold text-slate-700 mb-0.5 text-[10px]">
                                    Số thứ tự kế tiếp
                                  </label>
                                  <input
                                    type="number"
                                    min={1}
                                    value={cfgNextSeq}
                                    onChange={(e) => setCfgNextSeq(Math.max(1, Number(e.target.value) || 1))}
                                    className="w-full px-2 py-1 border border-slate-300 rounded-lg bg-white font-mono font-bold"
                                  />
                                </div>
                                <div>
                                  <label className="block font-bold text-slate-700 mb-0.5 text-[10px]">
                                    Số chữ số đệm
                                  </label>
                                  <input
                                    type="number"
                                    min={1}
                                    max={6}
                                    value={cfgSeqPadding}
                                    onChange={(e) =>
                                      setCfgSeqPadding(Math.min(6, Math.max(1, Number(e.target.value) || 3)))
                                    }
                                    className="w-full px-2 py-1 border border-slate-300 rounded-lg bg-white font-mono font-bold"
                                  />
                                </div>
                              </div>
                              <div>
                                <div className="flex flex-wrap items-center gap-1 mb-1">
                                  {['{seq}/GP-SXD', '{seq}/{year}/GP-SXD', '{seq}/{year}/{route}'].map((preset) => (
                                    <button
                                      key={preset}
                                      type="button"
                                      onClick={() => setCfgPattern(preset)}
                                      className={`px-2 py-0.5 rounded border font-mono text-[10px] font-bold cursor-pointer ${
                                        cfgPattern === preset
                                          ? 'bg-blue-600 text-white border-blue-600'
                                          : 'bg-white text-blue-800 border-blue-200 hover:bg-blue-100'
                                      }`}
                                    >
                                      {preset}
                                    </button>
                                  ))}
                                </div>
                                <input
                                  type="text"
                                  value={cfgPattern}
                                  onChange={(e) => setCfgPattern(e.target.value)}
                                  placeholder="{seq}/GP-SXD"
                                  className="w-full px-2 py-1 border border-slate-300 rounded-lg bg-white font-mono font-bold"
                                />
                              </div>
                              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                                <span className="text-[10px] text-blue-900">
                                  Xem trước:{' '}
                                  <strong className="font-mono">
                                    {repository.formatPermitNumber(cfgNextSeq, trip.departurePortId, {
                                      seqPadding: cfgSeqPadding,
                                      pattern: cfgPattern,
                                    })}
                                  </strong>
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const savedCfg = repository.savePermitNumberingConfig(
                                      {
                                        autoIncrement: autoIncrementPermitNext,
                                        nextSequence: cfgNextSeq,
                                        seqPadding: cfgSeqPadding,
                                        pattern: cfgPattern,
                                      },
                                      currentUser
                                    );
                                    const freshSuggested = repository.formatPermitNumber(
                                      savedCfg.nextSequence,
                                      trip.departurePortId
                                    );
                                    setPermitOrderNumber(freshSuggested);
                                    setShowPermitNumberConfig(false);
                                    setActionSuccessMsg(
                                      `Đã cập nhật bộ đếm số Giấy phép tự động. Số đề xuất hiện tại: ${freshSuggested}.`
                                    );
                                  }}
                                  className="px-2.5 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-bold cursor-pointer"
                                >
                                  Áp dụng
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div>
                        <label className="block font-bold text-slate-700 text-[11px] mb-1">
                          Ngày giờ ký Office (*):
                        </label>
                        <input
                          type="datetime-local"
                          value={permitIssuedAtLocal}
                          onChange={(e) => setPermitIssuedAtLocal(e.target.value)}
                          className="w-full px-2 py-1.5 border border-slate-300 rounded-lg font-semibold text-[11px]"
                        />
                      </div>
                      <div>
                        <label className="block font-bold text-slate-700 text-[11px] mb-1">
                          Người ký Office:
                        </label>
                        <input
                          type="text"
                          value={permitSignerName}
                          onChange={(e) => setPermitSignerName(e.target.value)}
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-semibold text-[11px]"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block font-bold text-slate-700 text-[11px] mb-1">
                        Tệp PDF / Ảnh Giấy phép có dấu đỏ (*):
                      </label>
                      <label className="flex items-center justify-center gap-2 px-3 py-2 border-2 border-dashed border-blue-300 bg-blue-50/50 hover:bg-blue-50 rounded-xl cursor-pointer font-bold text-blue-800 text-[11px]">
                        {isUploadingPdf ? (
                          <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                        ) : (
                          <UploadCloud className="w-4 h-4 shrink-0" />
                        )}
                        <span className="truncate">{permitPdfName || 'Chọn file PDF / ảnh đã ký số từ Office'}</span>
                        <input
                          type="file"
                          accept=".pdf,application/pdf,image/png,image/jpeg,image/webp"
                          onChange={handleUploadSignedPdfFile}
                          className="hidden"
                        />
                      </label>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={
                      isUploadingPdf ||
                      !canEditDept ||
                      !['DANG_TRINH_OFFICE', 'DA_DUYET'].includes(canonicalStatus || '')
                    }
                    onClick={handlePublishPermit}
                    className="w-full py-2.5 px-3 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-xl font-black flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
                  >
                    {isUploadingPdf ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4" />
                    )}
                    <span>Phát hành Giấy phép lên ứng dụng (DA_CAP_PHEP)</span>
                  </button>
                </>
              )}
            </div>
          </section>
        </div>
      </div>

      {/* MODALS */}
      {showWeatherSuspendModal && (
        <div className="fixed inset-0 z-[90] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4">
          <div className="bg-white rounded-2xl p-5 sm:p-6 max-w-md w-full max-h-[92dvh] overflow-y-auto shadow-2xl border border-rose-200 space-y-4 text-xs">
            <h3 className="text-sm font-black text-rose-950 uppercase">
              Kích hoạt Tạm dừng toàn tuyến do thời tiết xấu
            </h3>
            <p className="text-slate-600">
              Toàn bộ hồ sơ đang chờ Sở xử lý sẽ tự động chuyển sang <strong>Tạm dừng thời tiết</strong> và dừng đếm đồng hồ SLA.
            </p>
            <textarea
              rows={3}
              value={weatherSuspendReason}
              onChange={(e) => setWeatherSuspendReason(e.target.value)}
              className="w-full p-2.5 border border-slate-300 rounded-xl"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowWeatherSuspendModal(false)}
                className="px-4 py-2 bg-slate-100 rounded-xl font-semibold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={handleConfirmWeatherSuspend}
                className="px-4 py-2 bg-rose-600 text-white rounded-xl font-bold cursor-pointer"
              >
                Xác nhận tạm dừng toàn tuyến
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL XÁC ĐỊNH BÊN SAI (CẢNG HAY CHỦ TÀU) & TRẢ HỒ SƠ KHÔNG ĐẠT */}
      {showReturnFaultModal && (
        <div className="fixed inset-0 z-[90] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4">
          <div className="bg-white rounded-2xl p-5 sm:p-6 max-w-xl w-full max-h-[92dvh] overflow-y-auto shadow-2xl border border-amber-200 space-y-4 text-xs">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-black text-slate-900 uppercase">
                  Xác định bên gây sai sót &amp; Trả hồ sơ không đạt
                </h3>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Hồ sơ <strong>{trip.tripNumber}</strong> — Tàu <strong>{trip.vesselName}</strong> ({trip.vesselRegNumber})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowReturnFaultModal(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Bước 1: Chọn bên sai */}
            <div className="space-y-1.5">
              <label className="block font-black text-slate-800 uppercase text-[11px]">
                Bước 1. Xác định sai sót do bên nào (*):
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => setFaultParty('BQL_CANG')}
                  className={`p-3 rounded-xl border-2 text-left transition cursor-pointer ${
                    faultParty === 'BQL_CANG'
                      ? 'bg-orange-50 border-orange-500 text-orange-950 shadow-xs'
                      : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <p className="font-black text-xs">1. Sai do Ban Quản lý Cảng</p>
                  <p className="text-[11px] mt-0.5 opacity-85">
                    Trả về BQL Cảng ({trip.departurePortName}) kiểm tra lại Phụ lục 01 / Thông báo chấp thuận.
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setFaultParty('CHU_TAU')}
                  className={`p-3 rounded-xl border-2 text-left transition cursor-pointer ${
                    faultParty === 'CHU_TAU'
                      ? 'bg-amber-50 border-amber-500 text-amber-950 shadow-xs'
                      : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <p className="font-black text-xs">2. Sai do Chủ tàu / Thuyền trưởng</p>
                  <p className="text-[11px] mt-0.5 opacity-85">
                    Trả về tài khoản Chủ tàu ({trip.captainName}) chỉnh sửa hồ sơ &amp; nộp thẳng lại Sở.
                  </p>
                </button>
              </div>
            </div>

            {/* Bước 2: Phạm vi / Nhóm sai sót tương ứng */}
            <div>
              <label className="block font-black text-slate-800 uppercase text-[11px] mb-1">
                Bước 2. {faultParty === 'BQL_CANG' ? 'Nội dung sai sót của BQL Cảng' : 'Phạm vi yêu cầu Chủ tàu chỉnh sửa'}:
              </label>
              {faultParty === 'BQL_CANG' ? (
                <select
                  value={portReturnScope}
                  onChange={(e) => setPortReturnScope(e.target.value as ReturnScope)}
                  className="w-full p-2.5 border border-orange-300 rounded-xl bg-white font-semibold"
                >
                  <option value="bql_sai_kiem_tra_ben">Sai sót kết quả kiểm tra thực tế tại bến (Phụ lục 01)</option>
                  <option value="bql_sai_thong_bao">Sai sót trên Thông báo chấp thuận của BQL Cảng</option>
                  <option value="bql_thieu_xac_minh_phi">Chưa xác minh đầy đủ chứng từ nộp phí, lệ phí (R11)</option>
                  <option value="bql_lech_doi_chieu">Số liệu kiểm tra tại bến lệch với hồ sơ Chủ tàu</option>
                </select>
              ) : (
                <select
                  value={captainReturnScope}
                  onChange={(e) => setCaptainReturnScope(e.target.value as ReturnScope)}
                  className="w-full p-2.5 border border-amber-300 rounded-xl bg-white font-semibold"
                >
                  <option value="bo_sung_chung_tu">Bổ sung chứng từ đính kèm / biên lai phí / thông tin</option>
                  <option value="sua_thong_tin_chung">Sửa thông tin chuyến / giờ chạy / hàng hóa</option>
                  <option value="sua_thuyen_vien">Sửa danh sách thuyền viên &amp; chứng chỉ chuyên môn</option>
                  <option value="sua_hanh_khach">Sửa danh sách hành khách / số lượng người</option>
                  <option value="sua_toan_bo">Chỉnh sửa toàn bộ hồ sơ</option>
                </select>
              )}
            </div>

            {/* Bước 3: Lý do chi tiết + Gợi ý nhanh */}
            <div className="space-y-1.5">
              <label className="block font-black text-slate-800 uppercase text-[11px]">
                Bước 3. Lý do trả hồ sơ &amp; yêu cầu khắc phục (*):
              </label>
              <div className="flex flex-wrap gap-1.5">
                {(faultParty === 'BQL_CANG'
                  ? [
                      'Số liệu kiểm đếm hành khách/hàng hóa tại Phụ lục 01 chưa khớp hồ sơ Chủ tàu, đề nghị BQL Cảng xác minh lại.',
                      'Thông báo chấp thuận thiếu thông tin / chưa xác minh rõ biên lai nộp phí rời cảng (R11).',
                      'Biên bản kiểm tra thực tế (Phụ lục 01) cần bổ sung ảnh hiện trường và ghi chú kiểm tra an toàn.',
                    ]
                  : [
                      'Bản khai chung / Danh sách hành khách khai báo chưa chính xác, đề nghị Chủ tàu cập nhật lại.',
                      'Chứng chỉ chuyên môn thuyền viên hoặc giấy tờ tàu đính kèm bị mờ/thiếu, đề nghị bổ sung bản rõ nét.',
                      'Chứng từ nộp phí rời cảng chưa khớp mã giao dịch, đề nghị Chủ tàu bổ sung biên lai hợp lệ.',
                    ]
                ).map((sample, i) => (
                  <button
                    key={i}
                    type="button"
                    onClick={() => setReturnFaultReason(sample)}
                    className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[10px] font-semibold cursor-pointer text-left"
                  >
                    + Gợi ý {i + 1}
                  </button>
                ))}
              </div>
              <textarea
                rows={3}
                value={returnFaultReason}
                onChange={(e) => setReturnFaultReason(e.target.value)}
                placeholder={
                  faultParty === 'BQL_CANG'
                    ? 'Ghi rõ nội dung BQL Cảng cần kiểm tra / đính chính lại...'
                    : 'Ghi rõ nội dung Chủ tàu cần chỉnh sửa / bổ sung...'
                }
                className="w-full p-2.5 border border-slate-300 rounded-xl"
              />
            </div>

            {/* Xem trước luồng chuyển trạng thái */}
            <div
              className={`p-3 rounded-xl border text-[11px] ${
                faultParty === 'BQL_CANG'
                  ? 'bg-orange-50 border-orange-200 text-orange-950'
                  : 'bg-amber-50 border-amber-200 text-amber-950'
              }`}
            >
              {faultParty === 'BQL_CANG' ? (
                <p>
                  <strong>Đích trả hồ sơ:</strong> Ban Quản lý Cảng ({trip.departurePortName}) • Trạng thái:{' '}
                  <strong>TRA_BQL_CANG</strong> • Đồng hồ SLA Sở tạm dừng • Sau khi BQL Cảng cập nhật và gửi lại, hồ sơ quay về{' '}
                  <strong>CHO_SO_XU_LY</strong>.
                </p>
              ) : (
                <p>
                  <strong>Đích trả hồ sơ:</strong> Tài khoản Chủ tàu ({trip.captainName} — {trip.vesselName}) • Trạng thái:{' '}
                  <strong>TRA_CHU_TAU</strong> • Đồng hồ SLA Sở tạm dừng • Sau khi Chủ tàu chỉnh sửa &amp; nộp lại, hồ sơ chuyển thẳng về{' '}
                  <strong>CHO_SO_XU_LY</strong> (giữ Thông báo chấp thuận BQL Cảng).
                </p>
              )}
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowReturnFaultModal(false)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-semibold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={handleConfirmReturnByFault}
                className={`px-4 py-2 text-white rounded-xl font-black cursor-pointer ${
                  faultParty === 'BQL_CANG'
                    ? 'bg-orange-600 hover:bg-orange-700'
                    : 'bg-amber-600 hover:bg-amber-700'
                }`}
              >
                {faultParty === 'BQL_CANG'
                  ? 'Xác nhận trả về Ban Quản lý Cảng'
                  : 'Xác nhận trả về Chủ tàu'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showOfficeReturnModal && (
        <div className="fixed inset-0 z-[90] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4">
          <div className="bg-white rounded-2xl p-5 sm:p-6 max-w-md w-full max-h-[92dvh] overflow-y-auto shadow-2xl border border-rose-200 space-y-4 text-xs">
            <h3 className="text-sm font-black text-rose-950 uppercase">Ghi nhận Office trả lại</h3>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-bold text-slate-700 mb-1">Cấp trả trên Office:</label>
                <select
                  value={officeReturnerRole}
                  onChange={(e) => setOfficeReturnerRole(e.target.value as 'TRUONG_PHONG' | 'LANH_DAO_SO')}
                  className="w-full p-2 border border-slate-300 rounded-xl bg-white"
                >
                  <option value="TRUONG_PHONG">Trưởng phòng ATGT</option>
                  <option value="LANH_DAO_SO">Lãnh đạo Sở</option>
                </select>
              </div>
              <div>
                <label className="block font-bold text-slate-700 mb-1">Nhóm lỗi KPI:</label>
                <select
                  value={officeErrorGroup}
                  onChange={(e) => setOfficeErrorGroup(e.target.value as OfficeErrorGroup)}
                  className="w-full p-2 border border-slate-300 rounded-xl bg-white"
                >
                  <option value="loi_xu_ly">Lỗi xử lý (Trừ điểm CV)</option>
                  <option value="loi_ho_so">Lỗi hồ sơ / Chủ tàu (Không trừ CV)</option>
                </select>
              </div>
            </div>
            <textarea
              rows={3}
              value={officeReturnReason}
              onChange={(e) => setOfficeReturnReason(e.target.value)}
              placeholder="Ghi rõ nội dung trả lại từ phần mềm Office..."
              className="w-full p-2.5 border border-slate-300 rounded-xl"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowOfficeReturnModal(false)}
                className="px-4 py-2 bg-slate-100 rounded-xl font-semibold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={handleConfirmOfficeReturn}
                className="px-4 py-2 bg-rose-600 text-white rounded-xl font-bold cursor-pointer"
              >
                Ghi nhận trả lại
              </button>
            </div>
          </div>
        </div>
      )}

      {showRevokeModal && (
        <div className="fixed inset-0 z-[90] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4">
          <div className="bg-white rounded-2xl p-5 sm:p-6 max-w-md w-full max-h-[92dvh] overflow-y-auto shadow-2xl border border-rose-300 space-y-4 text-xs">
            <h3 className="text-sm font-black text-rose-950 uppercase">
              Thu hồi Giấy phép số {trip.orderNumber}
            </h3>
            <textarea
              rows={3}
              value={revokeReason}
              onChange={(e) => setRevokeReason(e.target.value)}
              placeholder="Nhập lý do thu hồi Giấy phép (tối thiểu 5 ký tự)..."
              className="w-full p-2.5 border border-slate-300 rounded-xl"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowRevokeModal(false)}
                className="px-4 py-2 bg-slate-100 rounded-xl font-semibold cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="button"
                onClick={handleConfirmRevoke}
                className="px-4 py-2 bg-rose-600 text-white rounded-xl font-bold cursor-pointer"
              >
                Xác nhận thu hồi
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal xem trước 3 biểu mẫu & Phụ lục 01 */}
      <OfficialFormsModal
        trip={trip}
        vessel={vessel}
        isOpen={showOfficialFormsModal}
        onClose={() => setShowOfficialFormsModal(false)}
        defaultTab={formsModalDefaultTab}
        allowUnmask={true}
      />

      {/* Modal xem trước & xuất dự thảo Giấy phép A4 (KHÔNG dấu đỏ) — Portal ra document.body để không bị header/nav che */}
      {showDraftOrderModal &&
        !isPermitLocked &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Xem trước bản dự thảo Giấy phép rời cảng"
            onClick={(e) => {
              if (e.target === e.currentTarget) setShowDraftOrderModal(false);
            }}
            className="fixed inset-0 z-[100] bg-slate-900/75 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 md:p-6 print:static print:inset-auto print:bg-white print:p-0 print:block"
          >
            <div className="bg-white rounded-2xl sm:rounded-[24px] w-full max-w-4xl max-h-[calc(100dvh-1rem)] sm:max-h-[92dvh] flex flex-col overflow-hidden shadow-2xl border border-slate-200 print:max-w-none print:max-h-none print:rounded-none print:shadow-none print:border-none">
              <div className="px-3 py-2.5 sm:px-5 sm:py-3.5 bg-[#072b61] text-white flex items-center justify-between gap-2 shrink-0 print:hidden">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <Ship className="w-4 h-4 text-[#fde68a] shrink-0" />
                  <span className="text-[11px] sm:text-xs font-black uppercase truncate">
                    Dự thảo Giấy phép rời cảng trình Office (Chưa đóng dấu đỏ)
                  </span>
                </div>
                <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => triggerPrintOrder()}
                    className="px-2.5 sm:px-3 py-1.5 bg-white hover:bg-blue-50 text-[#072b61] rounded-lg text-xs font-bold flex items-center gap-1 cursor-pointer transition"
                  >
                    <Printer className="w-3.5 h-3.5 shrink-0" />
                    <span className="hidden sm:inline">In trực tiếp</span>
                    <span className="sm:hidden">In</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowDraftOrderModal(false)}
                    aria-label="Đóng bản xem dự thảo"
                    className="px-2.5 sm:px-3 py-1.5 rounded-lg bg-white/15 hover:bg-rose-600 text-white text-xs font-bold flex items-center gap-1 cursor-pointer transition"
                  >
                    <X className="w-4 h-4 shrink-0" />
                    <span>Đóng</span>
                  </button>
                </div>
              </div>
              {/* Thanh chỉnh sửa Số Giấy phép dự thảo & thiết lập đánh số tự động (tự ẩn sau khi Giấy phép đã phát hành) */}
              {canEditPermitDraft && (
                <div className="px-3 sm:px-5 py-2.5 bg-[#edf4ff] border-b border-[#c9ddf8] space-y-2 text-xs shrink-0 print:hidden">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
                      <label className="font-extrabold text-[#082c61] whitespace-nowrap">
                        Giấy phép số:
                      </label>
                      <input
                        type="text"
                        value={permitOrderNumber}
                        onChange={(e) => setPermitOrderNumber(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            handleSaveDraftOrderNumber(undefined, true);
                          }
                        }}
                        placeholder={repository.getSuggestedNextPermitNumber(trip.departurePortId)}
                        className="px-2.5 py-1.5 border border-[#a9c6f0] focus:border-[#0d62e8] focus:ring-2 focus:ring-blue-100 rounded-lg bg-white font-mono font-bold text-[#0b2144] w-48 sm:w-56 outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => handleSaveDraftOrderNumber(undefined, true)}
                        className="px-3 py-1.5 bg-[#0d62e8] hover:bg-[#0a52c4] text-white rounded-lg font-bold inline-flex items-center gap-1 cursor-pointer transition whitespace-nowrap"
                      >
                        <Check className="w-3.5 h-3.5" />
                        Lưu số dự thảo
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleUseAutoPermitNumber(true)}
                        className="px-2.5 py-1.5 bg-white hover:bg-blue-50 text-[#0c4a9c] border border-[#b9d4f7] rounded-lg font-bold inline-flex items-center gap-1 cursor-pointer transition whitespace-nowrap"
                      >
                        <Sparkles className="w-3.5 h-3.5 text-[#0d62e8]" />
                        Lấy số tự động
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const latest = repository.getPermitNumberingConfig();
                          setCfgNextSeq(latest.nextSequence);
                          setCfgSeqPadding(latest.seqPadding);
                          setCfgPattern(latest.pattern);
                          setAutoIncrementPermitNext(latest.autoIncrement);
                          setShowModalPermitNumberConfig((prev) => !prev);
                        }}
                        className={`px-2.5 py-1.5 rounded-lg font-bold inline-flex items-center gap-1 cursor-pointer border transition whitespace-nowrap ${
                          showModalPermitNumberConfig
                            ? 'bg-[#082c61] text-white border-[#082c61]'
                            : 'bg-white hover:bg-slate-50 text-slate-700 border-slate-300'
                        }`}
                      >
                        <SlidersHorizontal className="w-3.5 h-3.5" />
                        {showModalPermitNumberConfig ? 'Đóng thiết lập tự động' : 'Thiết lập tự động'}
                      </button>
                    </div>
                  </div>

                  {draftModalNotice && (
                    <p className="text-[11px] font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1">
                      {draftModalNotice}
                    </p>
                  )}

                  {showModalPermitNumberConfig && (
                    <div className="p-3 bg-white border border-[#c5ddf8] rounded-xl space-y-2.5 shadow-2xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-extrabold text-[#082c61] uppercase text-[11px]">
                          Thiết lập quy tắc cấp số Giấy phép tự động
                        </span>
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="text-[10px] font-semibold text-slate-500">Mẫu nhanh:</span>
                          {['{seq}/GP-SXD', '{seq}/{year}/GP-SXD', '{seq}/{year}/{route}'].map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => setCfgPattern(preset)}
                              className={`px-2 py-0.5 rounded border font-mono text-[10px] font-bold cursor-pointer ${
                                cfgPattern === preset
                                  ? 'bg-blue-600 text-white border-blue-600'
                                  : 'bg-blue-50 text-blue-800 border-blue-200 hover:bg-blue-100'
                              }`}
                            >
                              {preset}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <div>
                          <label className="block font-bold text-slate-700 mb-0.5 text-[11px]">
                            Số thứ tự kế tiếp
                          </label>
                          <input
                            type="number"
                            min={1}
                            value={cfgNextSeq}
                            onChange={(e) => setCfgNextSeq(Math.max(1, Number(e.target.value) || 1))}
                            className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono font-bold bg-white"
                          />
                        </div>
                        <div>
                          <label className="block font-bold text-slate-700 mb-0.5 text-[11px]">
                            Số chữ số đệm (1 = 59, 3 = 059)
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={6}
                            value={cfgSeqPadding}
                            onChange={(e) =>
                              setCfgSeqPadding(Math.min(6, Math.max(1, Number(e.target.value) || 1)))
                            }
                            className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono font-bold bg-white"
                          />
                        </div>
                        <div>
                          <label className="block font-bold text-slate-700 mb-0.5 text-[11px]">
                            Mẫu số (<code className="font-mono">{'{seq}'}</code>,{' '}
                            <code className="font-mono">{'{year}'}</code>,{' '}
                            <code className="font-mono">{'{route}'}</code>)
                          </label>
                          <input
                            type="text"
                            value={cfgPattern}
                            onChange={(e) => setCfgPattern(e.target.value)}
                            placeholder="{seq}/GP-SXD"
                            className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono font-bold bg-white"
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-100">
                        <label className="flex items-center gap-2 text-[11px] text-slate-700 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={autoIncrementPermitNext}
                            onChange={(e) => setAutoIncrementPermitNext(e.target.checked)}
                            className="w-3.5 h-3.5 accent-blue-600 cursor-pointer"
                          />
                          <span>Tự động tăng số thứ tự sau mỗi lần phát hành Giấy phép</span>
                        </label>
                        <div className="flex items-center gap-2.5">
                          <span className="text-[11px] text-blue-900">
                            Xem trước:{' '}
                            <strong className="font-mono text-[#0d62e8]">
                              {repository.formatPermitNumber(cfgNextSeq, trip.departurePortId, {
                                seqPadding: cfgSeqPadding,
                                pattern: cfgPattern,
                              })}
                            </strong>
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              handleApplyAutoNumberingConfig(
                                () => setShowModalPermitNumberConfig(false),
                                true
                              )
                            }
                            className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-bold cursor-pointer transition"
                          >
                            Áp dụng ngay
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="flex-1 min-h-0 overflow-y-auto overflow-x-auto bg-slate-100 p-2 sm:p-4 print:overflow-visible print:bg-white print:p-0">
                <DigitalOrderA4
                  trip={trip}
                  vessel={vessel}
                  isDraftForSignature={true}
                  omitIslandInfo={true}
                  orderNumberOverride={isPermitLocked ? trip.orderNumber : permitOrderNumber}
                  canEditOrderNumber={canEditPermitDraft}
                  onSaveOrderNumber={(nextNum) => handleSaveDraftOrderNumber(nextNum, true)}
                />
              </div>
            </div>
          </div>,
          document.body
        )}

      <BpPermitViewerModal
        isOpen={showIssuedPermitModal}
        onClose={() => setShowIssuedPermitModal(false)}
        trip={trip}
      />

      {/* Khung render ẩn ngoài màn hình để xuất PDF trực tiếp từ mục 3B ngay cả khi chưa mở cửa sổ Xem dự thảo */}
      {isExportingPdf &&
        !showDraftOrderModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            aria-hidden="true"
            className="fixed -left-[10000px] top-0 w-[794px] bg-white pointer-events-none select-none -z-50 print:hidden"
          >
            <DigitalOrderA4
              trip={trip}
              vessel={vessel}
              showActions={false}
              isDraftForSignature={true}
              omitIslandInfo={true}
              orderNumberOverride={permitOrderNumber}
            />
          </div>,
          document.body
        )}
    </div>
  );
};
