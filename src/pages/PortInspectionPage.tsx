/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  UserAccount,
  TripRecord,
  PortInspectionAppendix01,
  BqlChecklistItemResult,
  ChecklistItemStatus,
  ReturnScope,
  normalizeStatus,
} from '../types';
import { repository } from '../services/repository';
import { dispatchNewDossierEmailNotification } from '../services/emailNotificationService';
import { getUserAssignedPortIds, isUserAssignedToPort } from '../utils/userPermissions';
import {
  formatDateTime,
  formatMetric1,
  roundMetric1,
  getStatusInfo,
  getReturnScopeLabel,
} from '../utils/formatters';
import { isBqlQueueStatus } from '../utils/systemMetrics';
import { OfficialFormsModal } from '../components/OfficialFormsModal';
import { CoastalPageHero } from '../components/CoastalPageHero';
import { SearchableSelect } from '../components/SearchableSelect';
import { PaginationBar, usePagination } from '../components/PaginationBar';
import { DocumentPreviewModal, PreviewMetadataItem } from '../components/DocumentPreviewModal';
import { BpPermitViewerModal } from '../components/bp/BpPermitViewerModal';
import {
  ClipboardCheck,
  CheckCircle2,
  Camera,
  AlertTriangle,
  Eye,
  Lock,
  FileText,
  ShieldCheck,
  X,
  Paperclip,
  BadgeCheck,
  Calendar,
  Ship,
  UserCheck,
  FileCheck2,
  Upload,
  Trash2,
  ZoomIn,
  Clock,
  Receipt,
  Anchor,
  RotateCcw,
  ArrowLeft,
  ArrowRight,
  Search,
  MapPin,
  Users,
} from 'lucide-react';

type CertDetailTab = 'REGISTRATION' | 'TECH_SAFETY' | 'INSURANCE' | 'ALL_DOCS';

const DEFAULT_INSPECTION_PHOTOS: string[] = [];
const BQL_ISSUED_PERMIT_STATUSES = [
  'DA_CAP_PHEP',
  'TAM_GIU_BIEN_PHONG',
  'DA_XUAT_BEN',
  'DA_CAP_BEN',
  'HET_HIEU_LUC',
  'THU_HOI',
];

function compressImageToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Không thể đọc tệp ảnh.'));
    reader.onload = () => {
      const rawUrl = String(reader.result || '');
      const img = new Image();
      img.onerror = () => resolve(rawUrl);
      img.onload = () => {
        const maxDim = 1280;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(rawUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', 0.8));
      };
      img.src = rawUrl;
    };
    reader.readAsDataURL(file);
  });
}

function deriveDefaultIssueDate(expireDate?: string, fallback = '2026-01-05'): string {
  if (!expireDate || !/^\d{4}-\d{2}-\d{2}$/.test(expireDate)) return fallback;
  const year = Number(expireDate.slice(0, 4));
  if (isNaN(year) || year <= 2000) return fallback;
  return `${year - 1}${expireDate.slice(4)}`;
}

function formatViDate(isoDate?: string): string {
  if (!isoDate) return '---';
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    const [y, m, d] = isoDate.split('-');
    return `${d}/${m}/${y}`;
  }
  return isoDate;
}

function getCertValidityInfo(
  expireDate?: string,
  unlimitedWhenEmpty = false
): {
  label: string;
  colorClass: string;
  isExpired: boolean;
} {
  if (!expireDate) {
    if (unlimitedWhenEmpty) {
      return {
        label: 'Không thời hạn',
        colorClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
        isExpired: false,
      };
    }
    return {
      label: 'Chưa rõ hạn',
      colorClass: 'bg-slate-100 text-slate-600 border-slate-300',
      isExpired: false,
    };
  }
  const exp = new Date(`${expireDate}T23:59:59`);
  const now = new Date();
  if (isNaN(exp.getTime())) {
    return {
      label: 'Chưa xác định',
      colorClass: 'bg-slate-100 text-slate-600 border-slate-300',
      isExpired: false,
    };
  }
  const diffDays = Math.ceil((exp.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
  if (diffDays < 0) {
    return {
      label: `ĐÃ HẾT HẠN (${Math.abs(diffDays)} ngày)`,
      colorClass: 'bg-rose-100 text-rose-800 border-rose-300',
      isExpired: true,
    };
  }
  if (diffDays <= 45) {
    return {
      label: `Sắp hết hạn (còn ${diffDays} ngày)`,
      colorClass: 'bg-amber-50 text-amber-800 border-amber-300',
      isExpired: false,
    };
  }
  return {
    label: `Còn hiệu lực (${diffDays} ngày)`,
    colorClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    isExpired: false,
  };
}

interface PortInspectionPageProps {
  currentUser: UserAccount;
  initialTripId?: string;
  onNavigate: (page: string, tripId?: string) => void;
}

export const PortInspectionPage: React.FC<PortInspectionPageProps> = ({
  currentUser,
  initialTripId,
  onNavigate,
}) => {
  const [, setRepoTick] = useState(0);
  const [nowTick, setNowTick] = useState<Date>(() => new Date());
  const trips = repository.getTrips();
  const adminConfig = repository.getAdminConfig();
  const userAssignedPortIds = useMemo(() => getUserAssignedPortIds(currentUser), [currentUser]);
  const hasPortScope = currentUser.role === 'PORT_STAFF' && userAssignedPortIds.length > 0;
  const assignedPortName = hasPortScope
    ? repository.getUserAssignedPortsLabel(currentUser) ||
      currentUser.department ||
      'Bến được phân công'
    : currentUser.department || 'Ban Quản lý Cảng tỉnh Quảng Ngãi';

  const [viewMode, setViewMode] = useState<'LIST' | 'DETAIL'>(initialTripId ? 'DETAIL' : 'LIST');
  const [listFilterTab, setListFilterTab] = useState<'ACTIONABLE' | 'HISTORY'>('ACTIONABLE');
  const [listSearch, setListSearch] = useState<string>('');
  const [permitViewerTrip, setPermitViewerTrip] = useState<TripRecord | null>(null);

  const inspectableTrips = trips
    .filter((t) => {
      if (!isBqlQueueStatus(t.status)) return false;
      if (hasPortScope) {
        return isUserAssignedToPort(currentUser, t.departurePortId);
      }
      return true;
    })
    .sort((a, b) => {
      const aOwn = !hasPortScope || isUserAssignedToPort(currentUser, a.departurePortId) ? 0 : 1;
      const bOwn = !hasPortScope || isUserAssignedToPort(currentUser, b.departurePortId) ? 0 : 1;
      if (aOwn !== bOwn) return aOwn - bOwn;
      const aRet = normalizeStatus(a.status) === 'TRA_BQL_CANG' ? 0 : 1;
      const bRet = normalizeStatus(b.status) === 'TRA_BQL_CANG' ? 0 : 1;
      return aRet - bRet;
    });
  const arrivingTrips = trips.filter(
    (t) =>
      normalizeStatus(t.status) === 'DA_XUAT_BEN' &&
      (currentUser.role === 'ADMIN' ||
        !hasPortScope ||
        isUserAssignedToPort(currentUser, t.arrivalPortId))
  );

  const prioritizedBqlList = useMemo(() => {
    const scoped = trips.filter((t) => {
      if (hasPortScope) {
        return isUserAssignedToPort(currentUser, t.departurePortId);
      }
      return true;
    });

    return scoped
      .map((t) => {
        const st = normalizeStatus(t.status);
        const isActionable = st === 'CHO_KIEM_TRA' || st === 'TRA_BQL_CANG';
        const isInspectedHistory =
          !isActionable &&
          (Boolean(t.portInspection) ||
            Boolean(t.approvalNotice) ||
            [
              'TRA_CHU_TAU',
              'KHONG_CHAP_THUAN',
              'CHO_SO_XU_LY',
              'DA_CHAP_THUAN',
              'DA_DUYET',
              'DANG_TRINH_OFFICE',
              'OFFICE_TRA_LAI',
              'DA_CAP_PHEP',
              'DA_XUAT_BEN',
              'DA_CAP_BEN',
              'TAM_DUNG_THOI_TIET',
              'TAM_GIU_BIEN_PHONG',
              'THU_HOI',
              'HET_HIEU_LUC',
            ].includes(st));
        const clock = repository.computeBqlClockMinutes(t, nowTick);
        const remainingMinutes = roundMetric1(adminConfig.bqlProcessingSlaMinutes - clock.netMinutes);
        const hasFeeDoc =
          Boolean(t.feeTransactionCode?.trim()) ||
          Boolean(t.uploadedDocuments?.some((d) => d.category === 'FEE_RECEIPT'));
        return {
          trip: t,
          canonicalStatus: st,
          isActionable,
          isInspectedHistory,
          clock,
          remainingMinutes,
          hasFeeDoc,
        };
      })
      .sort((a, b) => {
        if (a.isActionable !== b.isActionable) return a.isActionable ? -1 : 1;
        if (a.isActionable && b.isActionable) {
          if (a.clock.isRed !== b.clock.isRed) return a.clock.isRed ? -1 : 1;
          const aRet = a.canonicalStatus === 'TRA_BQL_CANG' ? 0 : 1;
          const bRet = b.canonicalStatus === 'TRA_BQL_CANG' ? 0 : 1;
          if (aRet !== bRet) return aRet - bRet;
          if (a.clock.isAmber !== b.clock.isAmber) return a.clock.isAmber ? -1 : 1;
          return (
            new Date(a.trip.scheduledDepartureTime).getTime() -
            new Date(b.trip.scheduledDepartureTime).getTime()
          );
        }
        const aTs = new Date(
          a.trip.portInspection?.inspectedAt || a.trip.submittedAt || a.trip.scheduledDepartureTime
        ).getTime();
        const bTs = new Date(
          b.trip.portInspection?.inspectedAt || b.trip.submittedAt || b.trip.scheduledDepartureTime
        ).getTime();
        return bTs - aTs;
      });
  }, [trips, currentUser, hasPortScope, nowTick, adminConfig.bqlProcessingSlaMinutes]);

  const actionableItems = useMemo(
    () => prioritizedBqlList.filter((item) => item.isActionable),
    [prioritizedBqlList]
  );
  const historyItems = useMemo(
    () => prioritizedBqlList.filter((item) => item.isInspectedHistory),
    [prioritizedBqlList]
  );

  const filteredListItems = useMemo(() => {
    const base = listFilterTab === 'ACTIONABLE' ? actionableItems : historyItems;
    const q = listSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter(({ trip }) =>
      [
        trip.tripNumber,
        trip.vesselName,
        trip.vesselRegNumber,
        trip.captainName,
        trip.routeName,
        trip.departurePortName,
        trip.arrivalPortName,
        trip.approvalNotice?.noticeNumber || '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  }, [listFilterTab, actionableItems, historyItems, listSearch]);

  const portInspectionPageSize = Math.max(1, adminConfig.portInspectionPageSize || 10);
  const listPagination = usePagination(
    filteredListItems,
    `${listFilterTab}|${listSearch}`,
    portInspectionPageSize
  );

  const [selectedTripId, setSelectedTripId] = useState<string>(
    initialTripId || inspectableTrips[0]?.id || trips[0]?.id || ''
  );

  useEffect(() => {
    const unsub = repository.subscribe(() => setRepoTick((t) => t + 1));
    const timer = window.setInterval(() => setNowTick(new Date()), 15000);
    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (initialTripId) {
      setSelectedTripId(initialTripId);
      setViewMode('DETAIL');
    }
  }, [initialTripId]);

  const selectedTrip = trips.find((t) => t.id === selectedTripId);
  const canonicalStatus = selectedTrip ? normalizeStatus(selectedTrip.status) : undefined;
  const selectedVessel = selectedTrip
    ? repository.getVesselById(selectedTrip.vesselId) ||
      repository.getVessels().find((v) => v.regNumber === selectedTrip.vesselRegNumber)
    : undefined;

  const canConcludeRole = currentUser.role === 'PORT_STAFF' || currentUser.role === 'ADMIN';
  const shiftPortValidation = selectedTrip
    ? repository.validateShiftAndPortForAction(currentUser, selectedTrip.departurePortId, nowTick)
    : { allowed: canConcludeRole, reason: '' };
  const canConclude = canConcludeRole && shiftPortValidation.allowed;
  const isActionableStatus = canonicalStatus === 'CHO_KIEM_TRA' || canonicalStatus === 'TRA_BQL_CANG';
  const isSubmittedToDept = Boolean(
    canonicalStatus &&
      [
        'CHO_SO_XU_LY',
        'DA_CHAP_THUAN',
        'DA_DUYET',
        'DANG_TRINH_OFFICE',
        'OFFICE_TRA_LAI',
        'DA_CAP_PHEP',
        'DA_XUAT_BEN',
        'DA_CAP_BEN',
        'TAM_DUNG_THOI_TIET',
        'TAM_GIU_BIEN_PHONG',
      ].includes(canonicalStatus)
  );
  // Hồ sơ đã gửi lên Sở Xây dựng (hoặc không còn ở trạng thái chờ BQL Cảng xử lý / khác bến phụ trách) chỉ được xem lại, không được chỉnh sửa
  const isFormReadOnly = !isActionableStatus || !canConclude;
  const bqlClock = selectedTrip ? repository.computeBqlClockMinutes(selectedTrip, nowTick) : null;

  // Thông tin bổ sung theo mẫu Xác nhận kết quả kiểm tra thực tế (Phụ lục 01)
  const [movementDirection, setMovementDirection] = useState<'DEPARTURE' | 'ARRIVAL'>('DEPARTURE');
  const [nationality, setNationality] = useState<string>('Việt Nam');
  const [enginePowerCv, setEnginePowerCv] = useState<number>(105);
  const [deadweightTons, setDeadweightTons] = useState<number>(6);

  // Mục I: Hồ sơ giấy tờ, tài liệu của tàu
  const [certRegIssueDate, setCertRegIssueDate] = useState<string>('2018-01-05');
  const [certRegExpireDate, setCertRegExpireDate] = useState<string>('');
  const [certRegNote, setCertRegNote] = useState<string>('');
  const [certTechIssueDate, setCertTechIssueDate] = useState<string>('2025-12-30');
  const [certTechExpireDate, setCertTechExpireDate] = useState<string>('2026-12-30');
  const [certTechNote, setCertTechNote] = useState<string>('');
  const [certInsIssueDate, setCertInsIssueDate] = useState<string>('2026-03-10');
  const [certInsExpireDate, setCertInsExpireDate] = useState<string>('2027-03-10');
  const [certInsNote, setCertInsNote] = useState<string>('');
  const [certDetailTab, setCertDetailTab] = useState<CertDetailTab | null>(null);

  // Mục II: Công tác kiểm tra điều kiện an toàn của phương tiện theo quy định (Phụ lục 01)
  const [checkCrewRosterMatch, setCheckCrewRosterMatch] = useState<boolean>(true);
  const [checkTechSafetyAndEnv, setCheckTechSafetyAndEnv] = useState<boolean>(true);
  const [noteTechSafetyAndEnv, setNoteTechSafetyAndEnv] = useState<string>('');
  const [checkCertsAndCrewQual, setCheckCertsAndCrewQual] = useState<boolean>(true);
  const [noteCertsAndCrewQual, setNoteCertsAndCrewQual] = useState<string>('');
  const [checkFireAndPollution, setCheckFireAndPollution] = useState<boolean>(true);
  const [noteFireAndPollution, setNoteFireAndPollution] = useState<string>('');
  const [checkOverloadAndPassengers, setCheckOverloadAndPassengers] = useState<boolean>(true);
  const [noteOverloadAndPassengers, setNoteOverloadAndPassengers] = useState<string>('');
  const [feeVerified, setFeeVerified] = useState<boolean>(true);
  const [feeVerifyNote, setFeeVerifyNote] = useState<string>('');

  // Mục III: Điều kiện an toàn thời tiết, vị trí neo đậu cảng/cầu bến
  const [checkBerthPositionSafe, setCheckBerthPositionSafe] = useState<boolean>(true);
  const [windForce, setWindForce] = useState<number>(4);
  const [waveHeight, setWaveHeight] = useState<number>(1.0);

  // Mục IV: Thủ tục tàu xuất cảng/bến
  const [actualCargoTons, setActualCargoTons] = useState<number>(0);
  const [actualPaxCount, setActualPaxCount] = useState<number>(10);
  const [actualLifeJackets, setActualLifeJackets] = useState<number>(14);
  const [crewOrDocChanged, setCrewOrDocChanged] = useState<boolean>(false);
  const [crewOrDocChangedDetails, setCrewOrDocChangedDetails] = useState<string>('');

  const [notes, setNotes] = useState<string>(
    'Đã kiểm tra thực tế phương tiện và các điều kiện an toàn tại bến đúng quy định.'
  );
  const [rejectReasonCategory, setRejectReasonCategory] = useState<string>('GIẤY_TỜ_HẾT_HẠN');
  const [rejectDetails, setRejectDetails] = useState<string>('');
  const [showPreviewModal, setShowPreviewModal] = useState<boolean>(false);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);
  const [actionSuccessMsg, setActionSuccessMsg] = useState<string | null>(null);

  // Modal Trả lại cho chủ tàu
  const [showReturnCaptainModal, setShowReturnCaptainModal] = useState<boolean>(false);
  const [returnScope, setReturnScope] = useState<ReturnScope>('bo_sung_chung_tu');
  const [returnReasonText, setReturnReasonText] = useState<string>('');
  const [returnModalError, setReturnModalError] = useState<string | null>(null);
  const [isSubmittingReturn, setIsSubmittingReturn] = useState<boolean>(false);

  // Ảnh chụp hiện trường tại cầu bến (có thể tải lên, xóa, xem phóng to)
  const [photos, setPhotos] = useState<string[]>(DEFAULT_INSPECTION_PHOTOS);
  const [previewPhotoUrl, setPreviewPhotoUrl] = useState<string | null>(null);
  const [photoUploadNotice, setPhotoUploadNotice] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const cameraPhotoInputRef = useRef<HTMLInputElement | null>(null);
  const [previewDocModal, setPreviewDocModal] = useState<{
    title: string;
    badgeText?: string;
    fileName?: string;
    fileType?: 'PDF' | 'IMAGE';
    fileSize?: string;
    uploadedAt?: string;
    uploadedByName?: string;
    note?: string;
    previewUrl?: string;
    storageKey?: string;
    serverUrl?: string;
    tripNumber?: string;
    docId?: string;
    docCategory?: string;
    emptyTitle?: string;
    emptyDescription?: string;
    metadata?: PreviewMetadataItem[];
  } | null>(null);

  const handlePhotoFilesSelected = async (fileList: FileList | null) => {
    if (isFormReadOnly) return;
    if (!fileList || fileList.length === 0) return;
    const validFiles = Array.from(fileList).filter((f) => f.type.startsWith('image/'));
    if (validFiles.length === 0) {
      setPhotoUploadNotice('Vui lòng chỉ chọn tệp hình ảnh (JPG, PNG, WEBP).');
      return;
    }

    try {
      const encoded = await Promise.all(validFiles.map((f) => compressImageToDataUrl(f)));
      setPhotos((prev) => [...prev, ...encoded]);
      setPhotoUploadNotice(`Đã tải lên ${encoded.length} ảnh chụp hiện trường mới.`);
    } catch {
      setPhotoUploadNotice('Có lỗi khi xử lý tệp ảnh, vui lòng thử lại.');
    } finally {
      if (photoInputRef.current) {
        photoInputRef.current.value = '';
      }
    }
  };

  const handleRemovePhoto = (indexToRemove: number) => {
    if (isFormReadOnly) return;
    setPhotos((prev) => prev.filter((_, idx) => idx !== indexToRemove));
    setPhotoUploadNotice(null);
  };

  // Đồng bộ toàn bộ form khi chuyển chuyến tàu cần kiểm tra
  useEffect(() => {
    if (!selectedTrip) return;
    const pi = selectedTrip.portInspection;
    const v =
      repository.getVesselById(selectedTrip.vesselId) ||
      repository.getVessels().find((item) => item.regNumber === selectedTrip.vesselRegNumber);

    setMovementDirection(pi?.movementDirection || 'DEPARTURE');
    setNationality(pi?.nationality || 'Việt Nam');
    setEnginePowerCv(pi?.enginePowerCv ?? v?.enginePowerCv ?? 105);
    setDeadweightTons(pi?.deadweightTons ?? v?.deadweightTons ?? 6);

    const regIssue = pi?.certRegistrationIssueDate || v?.registryDate || '2018-01-05';
    const techExpire = pi?.certTechSafetyExpireDate || v?.techSafetyExpireDate || v?.registryExpireDate || '2026-12-30';
    const techIssue = pi?.certTechSafetyIssueDate || deriveDefaultIssueDate(techExpire, '2025-12-30');
    const insExpire = pi?.certInsuranceExpireDate || v?.civilInsuranceExpireDate || '2027-03-10';
    const insIssue = pi?.certInsuranceIssueDate || deriveDefaultIssueDate(insExpire, '2026-03-10');

    setCertRegIssueDate(regIssue);
    setCertRegExpireDate(pi?.certRegistrationExpireDate || '');
    setCertRegNote(pi?.certRegistrationNote || '');
    setCertTechIssueDate(techIssue);
    setCertTechExpireDate(techExpire);
    setCertTechNote(pi?.certTechSafetyNote || '');
    setCertInsIssueDate(insIssue);
    setCertInsExpireDate(insExpire);
    setCertInsNote(pi?.certInsuranceNote || '');

    setCheckCrewRosterMatch(pi?.checkCrewRosterMatch ?? true);
    setCheckTechSafetyAndEnv(pi?.checkTechSafetyAndEnv ?? pi?.checkVesselDocuments ?? true);
    setNoteTechSafetyAndEnv(pi?.noteTechSafetyAndEnv || '');
    setCheckCertsAndCrewQual(pi?.checkCertsAndCrewQual ?? pi?.checkCrewCertificates ?? true);
    setNoteCertsAndCrewQual(pi?.noteCertsAndCrewQual || '');
    setCheckFireAndPollution(pi?.checkFireAndPollution ?? pi?.checkFireSafety ?? true);
    setNoteFireAndPollution(pi?.noteFireAndPollution || '');
    setCheckOverloadAndPassengers(
      pi?.checkOverloadAndPassengers ?? ((pi?.checkCargoSafety ?? true) && (pi?.checkActualPassengers ?? true))
    );
    setNoteOverloadAndPassengers(pi?.noteOverloadAndPassengers || '');

    const hasFeeDoc =
      Boolean(selectedTrip.feeTransactionCode?.trim()) ||
      Boolean(selectedTrip.uploadedDocuments?.some((d) => d.category === 'FEE_RECEIPT'));
    setFeeVerified(pi?.feeVerified ?? hasFeeDoc);
    setFeeVerifyNote(
      pi?.feeVerifyNote ||
        (selectedTrip.feeTransactionCode
          ? `Mã GD: ${selectedTrip.feeTransactionCode}`
          : hasFeeDoc
          ? 'Đã đối chiếu biên lai điện tử nộp phí rời cảng'
          : '')
    );

    setCheckBerthPositionSafe(pi?.checkBerthPositionSafe ?? pi?.checkWeatherCondition ?? true);
    setWindForce(pi?.currentWindForce ?? 4);
    setWaveHeight(pi?.currentWaveHeight ?? 1.0);

    setActualCargoTons(pi?.actualCargoTons ?? selectedTrip.cargoTons ?? 0);
    setActualPaxCount(pi?.actualPassengerCount ?? selectedTrip.passengerCount ?? 0);
    setActualLifeJackets(
      pi?.actualLifeJackets ?? selectedTrip.actualLifeJacketsReported ?? (selectedTrip.passengerCount || 10) + 4
    );
    setCrewOrDocChanged(pi?.crewOrDocChanged ?? false);
    setCrewOrDocChangedDetails(pi?.crewOrDocChangedDetails || '');

    setPhotos(pi?.photoUrls && pi.photoUrls.length > 0 ? pi.photoUrls : DEFAULT_INSPECTION_PHOTOS);
    setPhotoUploadNotice(null);

    setNotes(
      pi?.notes ||
        `Đã kiểm tra thực tế phương tiện ${selectedTrip.vesselName} tại bến đúng quy định.`
    );
    setRejectDetails(pi?.rejectReasonDetails || '');
    setPermissionNotice(null);
  }, [selectedTripId]);

  const handleOpenProcessTrip = (tripId: string) => {
    setPermissionNotice(null);
    setActionSuccessMsg(null);
    setReturnReasonText('');
    setReturnModalError(null);
    setSelectedTripId(tripId);
    setViewMode('DETAIL');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleBackToList = () => {
    setPermissionNotice(null);
    setShowReturnCaptainModal(false);
    setReturnModalError(null);
    setViewMode('LIST');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  if (viewMode === 'LIST') {
    const overdueCount = actionableItems.filter((item) => item.clock.isRed).length;
    const warningCount = actionableItems.filter((item) => !item.clock.isRed && item.clock.isAmber).length;
    const returnedByDeptCount = actionableItems.filter(
      (item) => item.canonicalStatus === 'TRA_BQL_CANG'
    ).length;

    return (
      <div className="w-full mx-auto space-y-5 transition-all duration-300">
        <CoastalPageHero
          title="Kiểm tra thực tế tại bến — Xác nhận điều kiện an toàn phương tiện"
          subtitle="Danh sách hồ sơ cần xử lý kiểm tra tại bến để cấp XÁC NHẬN KẾT QUẢ KIỂM TRA THỰC TẾ VỀ ĐIỀU KIỆN AN TOÀN PHƯƠNG TIỆN VÀ CÁC ĐIỀU KIỆN KHÁC THEO QUY ĐỊNH."
          icon={<ClipboardCheck className="w-7 h-7" />}
          badge={
            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2.5 py-0.5 rounded-full bg-[#f4cf47] text-[#072b61] text-[10px] font-black uppercase">
                Ban Quản lý Cảng • Định mức {adminConfig.bqlProcessingSlaMinutes} phút
              </span>
              <span className="text-[11px] text-blue-100 font-semibold inline-flex items-center gap-1">
                <MapPin className="w-3.5 h-3.5" />
                {assignedPortName}
              </span>
            </div>
          }
          rightContent={
            <div className="flex flex-wrap items-center gap-2">
              <div className="px-3.5 py-2 rounded-full bg-white/15 border border-white/25 text-white text-xs font-bold flex items-center gap-2">
                <UserCheck className="w-4 h-4 text-[#f4cf47]" />
                <span>{currentUser.fullName}</span>
              </div>
            </div>
          }
        />

        {actionSuccessMsg && (
          <div className="p-4 bg-emerald-50 border border-emerald-300 rounded-2xl flex items-start justify-between gap-3 text-xs text-emerald-950 font-semibold shadow-xs">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <span className="leading-relaxed">{actionSuccessMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => setActionSuccessMsg(null)}
              className="text-emerald-700 hover:text-emerald-950 cursor-pointer font-bold px-1 shrink-0"
              aria-label="Đóng thông báo"
            >
              ✕
            </button>
          </div>
        )}

        {/* 4 THẺ TỔNG QUAN HÀNG CHỜ KIỂM TRA TẠI BẾN */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="p-3.5 sm:p-4 bg-white rounded-2xl border border-[#dce8f7] shadow-xs flex flex-col items-center justify-center text-center gap-2 min-w-0">
            <div className="flex flex-wrap items-baseline justify-center gap-x-1.5 gap-y-0.5">
              <span className="text-[11px] font-bold uppercase text-slate-500">Hồ sơ cần xử lý:</span>
              <span className="text-xl sm:text-2xl font-black text-[#072b61] tabular-nums leading-none">
                {actionableItems.length}
              </span>
            </div>
            <span className="text-[11px] font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded-lg border border-blue-200 whitespace-nowrap">
              Chờ kiểm tra
            </span>
          </div>

          <div className="p-3.5 sm:p-4 bg-white rounded-2xl border border-amber-200 shadow-xs flex flex-col items-center justify-center text-center gap-2 min-w-0">
            <div className="flex flex-wrap items-baseline justify-center gap-x-1.5 gap-y-0.5">
              <span className="text-[11px] font-bold uppercase text-amber-800">Sở trả BQL xử lý lại:</span>
              <span className="text-xl sm:text-2xl font-black text-amber-700 tabular-nums leading-none">
                {returnedByDeptCount}
              </span>
            </div>
            <span className="text-[11px] font-bold text-amber-800 bg-amber-50 px-2 py-0.5 rounded-lg border border-amber-200 whitespace-nowrap">
              Ưu tiên rà soát
            </span>
          </div>

          <div className="p-3.5 sm:p-4 bg-white rounded-2xl border border-rose-200 shadow-xs flex flex-col items-center justify-center text-center gap-2 min-w-0">
            <div className="flex flex-wrap items-baseline justify-center gap-x-1.5 gap-y-0.5">
              <span className="text-[11px] font-bold uppercase text-rose-800">Quá hạn / Sắp hạn:</span>
              <span className="text-xl sm:text-2xl font-black text-rose-700 tabular-nums leading-none whitespace-nowrap">
                {overdueCount}
                <span className="text-sm font-bold text-amber-600 ml-1">/ {warningCount}</span>
              </span>
            </div>
            <span className="text-[11px] font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded-lg border border-rose-200 whitespace-nowrap">
              SLA {adminConfig.bqlProcessingSlaMinutes}p
            </span>
          </div>

          <div className="p-3.5 sm:p-4 bg-white rounded-2xl border border-emerald-200 shadow-xs flex flex-col items-center justify-center text-center gap-2 min-w-0">
            <div className="flex flex-wrap items-baseline justify-center gap-x-1.5 gap-y-0.5">
              <span className="text-[11px] font-bold uppercase text-emerald-800">Đã xử lý / Lịch sử:</span>
              <span className="text-xl sm:text-2xl font-black text-emerald-700 tabular-nums leading-none">
                {historyItems.length}
              </span>
            </div>
            <span className="text-[11px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-lg border border-emerald-200 whitespace-nowrap">
              Đã gửi Sở / Trả
            </span>
          </div>
        </div>

        {/* BỘ LỌC TAB & TÌM KIẾM */}
        <div className="bg-white rounded-[22px] border border-[#dce8f7] shadow-[0_12px_30px_-14px_rgba(10,60,130,0.12)] overflow-hidden">
          <div className="p-3.5 sm:p-4 border-b border-[#e5eef9] bg-[#f8fbff] flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 w-full md:w-auto">
              <button
                type="button"
                onClick={() => setListFilterTab('ACTIONABLE')}
                className={`flex-1 sm:flex-none justify-center px-3.5 sm:px-4 py-2.5 sm:py-2 rounded-xl text-xs font-extrabold transition cursor-pointer flex items-center gap-2 border ${
                  listFilterTab === 'ACTIONABLE'
                    ? 'bg-[#0d62e8] text-white border-[#0d62e8] shadow-xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-blue-50'
                }`}
              >
                <ClipboardCheck className="w-4 h-4 shrink-0" />
                <span className="truncate">Hồ sơ cần xử lý kiểm tra</span>
                <span
                  className={`px-1.5 py-0.5 rounded-md text-[10px] font-black tabular-nums shrink-0 ${
                    listFilterTab === 'ACTIONABLE'
                      ? 'bg-white/20 text-white'
                      : 'bg-blue-100 text-blue-800'
                  }`}
                >
                  {actionableItems.length}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setListFilterTab('HISTORY')}
                className={`flex-1 sm:flex-none justify-center px-3.5 sm:px-4 py-2.5 sm:py-2 rounded-xl text-xs font-extrabold transition cursor-pointer flex items-center gap-2 border ${
                  listFilterTab === 'HISTORY'
                    ? 'bg-[#072b61] text-white border-[#072b61] shadow-xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                }`}
              >
                <FileCheck2 className="w-4 h-4 shrink-0" />
                <span className="truncate">Lịch sử đã kiểm tra</span>
                <span
                  className={`px-1.5 py-0.5 rounded-md text-[10px] font-black tabular-nums shrink-0 ${
                    listFilterTab === 'HISTORY'
                      ? 'bg-white/20 text-white'
                      : 'bg-slate-100 text-slate-700'
                  }`}
                >
                  {historyItems.length}
                </span>
              </button>
            </div>

            <div className="relative w-full md:w-80">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={listSearch}
                onChange={(e) => setListSearch(e.target.value)}
                placeholder="Tìm mã hồ sơ, tên tàu, số ĐK, thuyền trưởng..."
                className="w-full pl-9 pr-3 py-2 text-xs bg-white text-slate-900 placeholder:text-slate-400 border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
              />
            </div>
          </div>

          {/* DANH SÁCH HỒ SƠ */}
          {listPagination.pageItems.length === 0 ? (
            <div className="p-10 text-center space-y-2">
              <ClipboardCheck className="w-10 h-10 text-slate-300 mx-auto" />
              <p className="text-sm font-bold text-slate-700">
                {listFilterTab === 'ACTIONABLE'
                  ? 'Hiện không có hồ sơ nào đang chờ kiểm tra thực tế tại bến.'
                  : 'Chưa có hồ sơ lịch sử kiểm tra phù hợp với bộ lọc.'}
              </p>
              <p className="text-xs text-slate-500">
                {listFilterTab === 'ACTIONABLE'
                  ? 'Khi Chủ tàu nộp hồ sơ mới hoặc Sở Xây dựng gửi yêu cầu rà soát lại, hồ sơ sẽ tự động hiển thị tại đây.'
                  : 'Thử thay đổi từ khóa tìm kiếm hoặc chuyển sang tab Hồ sơ cần xử lý.'}
              </p>
            </div>
          ) : (
            <>
              {/* GIAO DIỆN FLEXBOX SIÊU GỌN TRÊN MÀN HÌNH MOBILE / TABLET (< lg) */}
              <div className="lg:hidden flex flex-col gap-2 p-2.5 sm:p-3 bg-[#f4f8ff]/60">
                {listPagination.pageItems.map((item) => {
                  const {
                    trip,
                    canonicalStatus: st,
                    isActionable,
                    clock,
                    remainingMinutes,
                    hasFeeDoc,
                  } = item;
                  const stInfo = getStatusInfo(trip.status);
                  const cardToneClass =
                    isActionable && clock.isRed
                      ? 'bg-rose-50/75 border-rose-300'
                      : st === 'TRA_BQL_CANG'
                      ? 'bg-amber-50/75 border-amber-300'
                      : 'bg-white border-[#dce8f7]';

                  const procName =
                    trip.portInspection?.inspectorName ||
                    trip.approvalNotice?.inspectorName ||
                    trip.approvalNotice?.issuerName ||
                    (trip.lastReturnInfo?.benTra === 'BQL_CANG'
                      ? trip.lastReturnInfo.nguoiTraTen || trip.lastReturnInfo.traBoiName
                      : undefined);
                  const procId =
                    trip.portInspection?.inspectorId ||
                    trip.approvalNotice?.issuerId ||
                    (trip.lastReturnInfo?.benTra === 'BQL_CANG'
                      ? trip.lastReturnInfo.nguoiTraId || trip.lastReturnInfo.traBoiId
                      : undefined);
                  const matchedUser = procId ? repository.getUserById(procId) : undefined;
                  const procAccount =
                    trip.portInspection?.inspectorAccount ||
                    trip.portInspection?.inspectorEmail ||
                    trip.portInspection?.inspectorUsername ||
                    trip.approvalNotice?.inspectorAccount ||
                    trip.approvalNotice?.issuerAccount ||
                    (trip.lastReturnInfo?.benTra === 'BQL_CANG'
                      ? trip.lastReturnInfo.nguoiTraTaiKhoan || trip.lastReturnInfo.traBoiAccount
                      : undefined) ||
                    matchedUser?.email ||
                    matchedUser?.username;

                  return (
                    <article
                      key={trip.id}
                      className={`w-full min-w-0 flex flex-col gap-2 p-2.5 sm:px-3.5 sm:py-2.5 rounded-xl border shadow-[0_2px_10px_-6px_rgba(10,60,130,0.12)] transition ${cardToneClass}`}
                    >
                      {/* Hàng 1: Mã hồ sơ, phương tiện, thuyền trưởng & nhãn trạng thái (1 dòng trên tablet) */}
                      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-1.5 md:gap-2 min-w-0">
                        <div className="flex flex-wrap items-center justify-between md:justify-start gap-x-2 gap-y-1 min-w-0 flex-1">
                          <div className="inline-flex items-center gap-1.5 shrink-0">
                            <div className="w-6 h-6 rounded-lg bg-blue-50 border border-blue-100 flex items-center justify-center shrink-0">
                              <Ship className="w-3.5 h-3.5 text-[#0d62e8]" />
                            </div>
                            <span className="font-black text-xs sm:text-[13px] text-slate-900 tabular-nums tracking-tight whitespace-nowrap">
                              {trip.tripNumber}
                            </span>
                          </div>

                          {/* Nhãn trạng thái hiển thị ở góc phải dòng đầu trên Mobile (< md) */}
                          <span
                            className={`md:hidden inline-flex items-center justify-center px-2 py-0.5 rounded-full text-[10px] font-extrabold border leading-tight text-center ${stInfo.badgeBg} ${stInfo.badgeText} ${stInfo.badgeBorder}`}
                          >
                            {stInfo.label}
                          </span>

                          {/* Tên tàu, Số ĐK, Thuyền trưởng nối tiếp gọn gàng trên cùng dòng ở Tablet */}
                          <div className="w-full md:w-auto flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0 pt-1 md:pt-0 border-t md:border-t-0 border-[#e5eef9]">
                            <span className="hidden md:inline text-slate-300">•</span>
                            <span className="font-extrabold text-[13px] text-[#072b61] leading-tight break-words">
                              {trip.vesselName}
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200/80 text-slate-700 font-bold text-[10px] font-mono shrink-0">
                              {trip.vesselRegNumber}
                            </span>
                            <span className="text-[11px] text-slate-500 truncate">
                              • TT: <strong className="text-slate-700">{trip.captainName}</strong>
                            </span>
                          </div>
                        </div>

                        {/* Nhãn trạng thái cố định bên phải trên Tablet (md:) */}
                        <span
                          className={`hidden md:inline-flex items-center justify-center px-2.5 py-0.5 rounded-full text-[10px] font-extrabold border leading-tight whitespace-nowrap shrink-0 ${stInfo.badgeBg} ${stInfo.badgeText} ${stInfo.badgeBorder}`}
                        >
                          {stInfo.label}
                        </span>
                      </div>

                      {/* Hàng 2: Tuyến + Bến đi/đến + Giờ dự kiến + Hành khách/TV/Hàng hóa (Nằm trên CÙNG MỘT DÒNG ở Tablet) */}
                      <div
                        className="flex flex-col md:flex-row md:flex-nowrap md:items-center md:justify-between gap-1 md:gap-2 bg-white/90 rounded-lg border border-[#e2ecf9] px-2.5 py-1.5 min-w-0 text-[11px]"
                        title={`${trip.routeName} • ${trip.departurePortName} → ${trip.arrivalPortName}`}
                      >
                        <div className="flex flex-wrap md:flex-nowrap items-baseline md:items-center gap-x-1.5 gap-y-0.5 min-w-0 md:flex-1">
                          <span className="font-bold text-slate-800 whitespace-nowrap shrink-0">
                            {trip.routeName}
                          </span>
                          <span className="text-slate-300 shrink-0">•</span>
                          <span className="text-slate-600 md:truncate min-w-0 break-words">
                            {trip.departurePortName} → {trip.arrivalPortName}
                          </span>
                        </div>

                        <div className="flex flex-wrap md:flex-nowrap items-center justify-between md:justify-end gap-x-2.5 gap-y-0.5 pt-1 md:pt-0 border-t md:border-t-0 border-[#edf3fb] shrink-0">
                          <span className="font-bold text-blue-700 inline-flex items-center gap-1 tabular-nums whitespace-nowrap shrink-0">
                            <Calendar className="w-3 h-3 shrink-0" />
                            <span>{formatDateTime(trip.scheduledDepartureTime)}</span>
                          </span>
                          <span className="hidden md:inline text-slate-300 shrink-0">|</span>
                          <span className="font-semibold text-slate-700 inline-flex items-center gap-1 tabular-nums whitespace-nowrap shrink-0">
                            <Users className="w-3 h-3 text-slate-500 shrink-0" />
                            <span>
                              {trip.passengerCount} HK • {trip.crewMembers.length} TV •{' '}
                              <strong className="text-slate-900">{trip.cargoTons}T</strong>
                            </span>
                          </span>
                        </div>
                      </div>

                      {/* Hàng 3: Chứng từ phí, SLA/Lịch sử & Nút thao tác (gộp gọn 1 hàng trên Tablet) */}
                      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-2 min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 flex-1 text-[11px]">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold border whitespace-nowrap shrink-0 ${
                              hasFeeDoc
                                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                : 'bg-amber-50 text-amber-800 border-amber-200'
                            }`}
                          >
                            <Receipt className="w-3 h-3 shrink-0" />
                            {hasFeeDoc ? 'Đã đính kèm chứng từ phí' : 'Chưa thấy biên lai phí'}
                          </span>

                          {isActionable ? (
                            <span
                              className={`font-bold inline-flex items-center gap-1 tabular-nums whitespace-nowrap ${
                                clock.isRed
                                  ? 'text-rose-700'
                                  : clock.isAmber
                                  ? 'text-amber-700'
                                  : 'text-slate-600'
                              }`}
                            >
                              <Clock className="w-3 h-3 shrink-0" />
                              {clock.isRed ? (
                                <span>Quá hạn +{clock.overdueMinutes} phút</span>
                              ) : (
                                <span>
                                  Đã qua {formatMetric1(clock.netMinutes)}p • Còn{' '}
                                  {formatMetric1(Math.max(0, remainingMinutes))}p
                                </span>
                              )}
                            </span>
                          ) : (
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-600 min-w-0">
                              <span className="truncate max-w-full">
                                {trip.approvalNotice?.noticeNumber
                                  ? `TB: ${trip.approvalNotice.noticeNumber}`
                                  : trip.lastReturnInfo?.lyDo
                                  ? `Trả: ${trip.lastReturnInfo.lyDo.slice(0, 50)}${
                                      trip.lastReturnInfo.lyDo.length > 50 ? '…' : ''
                                    }`
                                  : `KT: ${formatDateTime(
                                      trip.portInspection?.inspectedAt ||
                                        trip.submittedAt ||
                                        trip.scheduledDepartureTime
                                    )}`}
                              </span>
                              {(procName || procAccount) && (
                                <span className="inline-flex flex-wrap items-center gap-1">
                                  <span className="text-slate-400">•</span>
                                  <span>XL:</span>
                                  <strong className="text-slate-800">
                                    {procName || 'CB BQL Cảng'}
                                  </strong>
                                  {procAccount && (
                                    <span className="font-mono text-[10px] text-blue-700 bg-blue-50 px-1.5 py-0.5 rounded border border-blue-100">
                                      {procAccount}
                                    </span>
                                  )}
                                </span>
                              )}
                            </div>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center justify-end gap-1.5 shrink-0">
                          {BQL_ISSUED_PERMIT_STATUSES.includes(st) && (
                            <button
                              type="button"
                              onClick={() => setPermitViewerTrip(trip)}
                              className="flex-1 sm:flex-none min-h-[36px] md:min-h-[32px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[11px] font-extrabold shadow-xs transition cursor-pointer whitespace-nowrap"
                            >
                              <FileCheck2 className="w-3.5 h-3.5 shrink-0" />
                              <span>Xem Giấy phép</span>
                            </button>
                          )}
                          {isActionable ? (
                            <button
                              type="button"
                              onClick={() => handleOpenProcessTrip(trip.id)}
                              className="flex-1 sm:flex-none min-h-[36px] md:min-h-[32px] inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 bg-[#0d62e8] hover:bg-[#0951c4] text-white rounded-lg text-[11px] font-extrabold shadow-xs transition cursor-pointer whitespace-nowrap"
                            >
                              <span>Xử lý</span>
                              <ArrowRight className="w-3.5 h-3.5 shrink-0" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => handleOpenProcessTrip(trip.id)}
                              className="flex-1 sm:flex-none min-h-[36px] md:min-h-[32px] inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 rounded-lg text-[11px] font-bold transition cursor-pointer whitespace-nowrap"
                            >
                              <Eye className="w-3.5 h-3.5 shrink-0" />
                              <span>Chi tiết</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {st === 'TRA_BQL_CANG' && trip.lastReturnInfo?.lyDo && (
                        <p className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1 break-words">
                          <strong>Sở yêu cầu rà soát:</strong> {trip.lastReturnInfo.lyDo}
                        </p>
                      )}
                    </article>
                  );
                })}
              </div>

              {/* BẢNG DỮ LIỆU TRÊN MÀN HÌNH DESKTOP (>= lg) */}
              <div className="hidden lg:block overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-[#d9e8fc] border-b border-[#bdd5f6] text-[11px] font-extrabold uppercase text-[#07244d]">
                      <th className="py-3 px-4">Hồ sơ &amp; Phương tiện</th>
                      <th className="py-3 px-4">Tuyến &amp; Giờ dự kiến</th>
                      <th className="py-3 px-4">Hành khách / Hàng hóa</th>
                      <th className="py-3 px-4">Trạng thái &amp; Thời hạn SLA</th>
                      <th className="py-3 px-4 text-right">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#d3e2f7]">
                    {listPagination.pageItems.map((item, idx) => {
                      const { trip, canonicalStatus: st, isActionable, clock, remainingMinutes, hasFeeDoc } = item;
                      const stInfo = getStatusInfo(trip.status);
                      const rowBgClass =
                        isActionable && clock.isRed
                          ? idx % 2 === 0
                            ? 'bg-rose-50/55 hover:bg-rose-100/70'
                            : 'bg-rose-100/60 hover:bg-rose-100/80'
                          : st === 'TRA_BQL_CANG'
                          ? idx % 2 === 0
                            ? 'bg-amber-50/55 hover:bg-amber-100/70'
                            : 'bg-amber-100/60 hover:bg-amber-100/80'
                          : idx % 2 === 0
                          ? 'bg-white hover:bg-blue-50/70'
                          : 'bg-[#eaf2fc] hover:bg-[#dceafb]';
                      return (
                        <tr
                          key={trip.id}
                          className={`transition-colors ${rowBgClass}`}
                        >
                          <td className="py-3.5 px-4 align-top">
                            <div className="flex items-start gap-2.5">
                              <div className="w-9 h-9 rounded-xl bg-blue-50 border border-blue-100 flex items-center justify-center shrink-0 mt-0.5">
                                <Ship className="w-4 h-4 text-[#0d62e8]" />
                              </div>
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-black text-slate-900">{trip.tripNumber}</span>
                                  <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-bold text-[10px]">
                                    {trip.vesselRegNumber}
                                  </span>
                                </div>
                                <p className="font-bold text-[#072b61] mt-0.5">{trip.vesselName}</p>
                                <p className="text-[11px] text-slate-500 mt-0.5">
                                  Thuyền trưởng: <strong className="text-slate-700">{trip.captainName}</strong>
                                </p>
                              </div>
                            </div>
                          </td>

                          <td className="py-3.5 px-4 align-top">
                            <p className="font-bold text-slate-800">{trip.routeName}</p>
                            <p className="text-[11px] text-slate-500 mt-0.5">
                              {trip.departurePortName} → {trip.arrivalPortName}
                            </p>
                            <p className="text-[11px] font-semibold text-blue-700 mt-1 inline-flex items-center gap-1">
                              <Calendar className="w-3 h-3" />
                              {formatDateTime(trip.scheduledDepartureTime)}
                            </p>
                          </td>

                          <td className="py-3.5 px-4 align-top">
                            <div className="space-y-1">
                              <p className="font-semibold text-slate-800 inline-flex items-center gap-1">
                                <Users className="w-3.5 h-3.5 text-slate-500" />
                                {trip.passengerCount} hành khách • {trip.crewMembers.length} thuyền viên
                              </p>
                              <p className="text-[11px] text-slate-600">
                                Hàng hóa: <strong>{trip.cargoTons} tấn</strong>
                              </p>
                              <span
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold border ${
                                  hasFeeDoc
                                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                    : 'bg-amber-50 text-amber-800 border-amber-200'
                                }`}
                              >
                                <Receipt className="w-3 h-3" />
                                {hasFeeDoc ? 'Đã đính kèm chứng từ phí' : 'Chưa thấy biên lai phí'}
                              </span>
                            </div>
                          </td>

                          <td className="py-3.5 px-4 align-top">
                            <div className="space-y-1.5">
                              <span
                                className={`inline-block px-2.5 py-1 rounded-lg text-[10px] font-black border ${stInfo.badgeBg} ${stInfo.badgeText} ${stInfo.badgeBorder}`}
                              >
                                {stInfo.label}
                              </span>

                              {isActionable ? (
                                <div
                                  className={`text-[11px] font-bold flex items-center gap-1 ${
                                    clock.isRed
                                      ? 'text-rose-700'
                                      : clock.isAmber
                                      ? 'text-amber-700'
                                      : 'text-slate-600'
                                  }`}
                                >
                                  <Clock className="w-3.5 h-3.5 shrink-0" />
                                  {clock.isRed ? (
                                    <span>Quá hạn +{clock.overdueMinutes} phút</span>
                                  ) : (
                                    <span>
                                      Đã qua {formatMetric1(clock.netMinutes)}p • Còn {formatMetric1(Math.max(0, remainingMinutes))}p
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <div className="space-y-0.5 text-[11px] text-slate-500">
                                  <p>
                                    {trip.approvalNotice?.noticeNumber
                                      ? `TB chấp thuận: ${trip.approvalNotice.noticeNumber}`
                                      : trip.lastReturnInfo?.lyDo
                                      ? `Lý do trả: ${trip.lastReturnInfo.lyDo.slice(0, 65)}${
                                          trip.lastReturnInfo.lyDo.length > 65 ? '…' : ''
                                        }`
                                      : `Kiểm tra: ${formatDateTime(
                                          trip.portInspection?.inspectedAt ||
                                            trip.submittedAt ||
                                            trip.scheduledDepartureTime
                                        )}`}
                                  </p>
                                  {(() => {
                                    const procName =
                                      trip.portInspection?.inspectorName ||
                                      trip.approvalNotice?.inspectorName ||
                                      trip.approvalNotice?.issuerName ||
                                      (trip.lastReturnInfo?.benTra === 'BQL_CANG'
                                        ? trip.lastReturnInfo.nguoiTraTen || trip.lastReturnInfo.traBoiName
                                        : undefined);
                                    const procId =
                                      trip.portInspection?.inspectorId ||
                                      trip.approvalNotice?.issuerId ||
                                      (trip.lastReturnInfo?.benTra === 'BQL_CANG'
                                        ? trip.lastReturnInfo.nguoiTraId || trip.lastReturnInfo.traBoiId
                                        : undefined);
                                    const matchedUser = procId
                                      ? repository.getUserById(procId)
                                      : undefined;
                                    const procAccount =
                                      trip.portInspection?.inspectorAccount ||
                                      trip.portInspection?.inspectorEmail ||
                                      trip.portInspection?.inspectorUsername ||
                                      trip.approvalNotice?.inspectorAccount ||
                                      trip.approvalNotice?.issuerAccount ||
                                      (trip.lastReturnInfo?.benTra === 'BQL_CANG'
                                        ? trip.lastReturnInfo.nguoiTraTaiKhoan || trip.lastReturnInfo.traBoiAccount
                                        : undefined) ||
                                      matchedUser?.email ||
                                      matchedUser?.username;
                                    if (!procName && !procAccount) return null;
                                    return (
                                      <p className="text-[11px] text-slate-600">
                                        Người xử lý:{' '}
                                        <strong className="text-slate-800">{procName || 'Cán bộ BQL Cảng'}</strong>
                                        {procAccount && (
                                          <span className="ml-1 font-mono text-[10px] text-blue-700 bg-blue-50 px-1.5 py-0.5 rounded border border-blue-100">
                                            {procAccount}
                                          </span>
                                        )}
                                      </p>
                                    );
                                  })()}
                                </div>
                              )}

                              {st === 'TRA_BQL_CANG' && trip.lastReturnInfo?.lyDo && (
                                <p className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1">
                                  <strong>Sở yêu cầu rà soát:</strong> {trip.lastReturnInfo.lyDo}
                                </p>
                              )}
                            </div>
                          </td>

                          <td className="py-3.5 px-4 align-top text-right">
                            <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                              {BQL_ISSUED_PERMIT_STATUSES.includes(st) && (
                                <button
                                  type="button"
                                  onClick={() => setPermitViewerTrip(trip)}
                                  className="inline-flex items-center gap-1.5 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-extrabold shadow-xs transition cursor-pointer"
                                >
                                  <FileCheck2 className="w-3.5 h-3.5" />
                                  <span>Xem Giấy phép</span>
                                </button>
                              )}
                              {isActionable ? (
                                <button
                                  type="button"
                                  onClick={() => handleOpenProcessTrip(trip.id)}
                                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-[#0d62e8] hover:bg-[#0951c4] text-white rounded-xl text-xs font-extrabold shadow-xs transition cursor-pointer"
                                >
                                  <span>Xử lý</span>
                                  <ArrowRight className="w-3.5 h-3.5" />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => handleOpenProcessTrip(trip.id)}
                                  className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 rounded-xl text-xs font-bold transition cursor-pointer"
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                  <span>Chi tiết</span>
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
            </>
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

        <BpPermitViewerModal
          isOpen={Boolean(permitViewerTrip)}
          onClose={() => setPermitViewerTrip(null)}
          trip={permitViewerTrip}
        />
      </div>
    );
  }

  if (!selectedTrip) {
    return (
      <div className="p-8 text-center bg-white rounded-2xl border border-slate-200 space-y-3">
        <p className="text-slate-600 text-sm font-bold">
          Không tìm thấy hồ sơ cần xử lý kiểm tra tại bến.
        </p>
        <button
          type="button"
          onClick={handleBackToList}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold cursor-pointer"
        >
          ← Quay lại danh sách hồ sơ cần xử lý
        </button>
      </div>
    );
  }

  const buildSynthesizedChecklist = (): BqlChecklistItemResult[] => {
    const mapByGroup = (groupCode: string): { ok: boolean; note: string } => {
      switch (groupCode) {
        case 'NHOM_1':
          return { ok: checkCertsAndCrewQual, note: noteCertsAndCrewQual };
        case 'NHOM_2':
          return { ok: checkCrewRosterMatch && checkCertsAndCrewQual, note: noteCertsAndCrewQual };
        case 'NHOM_3':
          return { ok: checkOverloadAndPassengers, note: noteOverloadAndPassengers };
        case 'NHOM_4':
          return { ok: checkOverloadAndPassengers, note: noteOverloadAndPassengers };
        case 'NHOM_5':
          return { ok: checkTechSafetyAndEnv, note: noteTechSafetyAndEnv };
        case 'NHOM_6':
          return { ok: checkFireAndPollution, note: noteFireAndPollution };
        case 'NHOM_7':
          return { ok: checkTechSafetyAndEnv && checkBerthPositionSafe, note: noteTechSafetyAndEnv };
        case 'NHOM_8':
          return { ok: feeVerified, note: feeVerifyNote };
        default:
          return { ok: checkTechSafetyAndEnv, note: '' };
      }
    };

    return adminConfig.bqlChecklistConfig.map((cfg) => {
      const mapped = mapByGroup(cfg.groupCode);
      return {
        itemId: cfg.id,
        groupCode: cfg.groupCode,
        groupTitle: cfg.groupTitle,
        label: cfg.label,
        status: (mapped.ok ? 'DAT' : 'KHONG_DAT') as ChecklistItemStatus,
        note: mapped.note,
      };
    });
  };

  const buildInspectionPayload = (conclusion: 'ELIGIBLE' | 'INELIGIBLE'): PortInspectionAppendix01 => {
    const actorAccount = (currentUser.email || currentUser.username || currentUser.id || '').trim();
    return {
      inspectorId: currentUser.id,
      inspectorName: currentUser.fullName,
      inspectorAccount: actorAccount,
      inspectorUsername: currentUser.username,
      inspectorEmail: currentUser.email,
      inspectedAt: new Date().toISOString(),
      movementDirection,
      nationality,
      enginePowerCv,
      deadweightTons,
      certRegistrationIssueDate: certRegIssueDate,
      certRegistrationExpireDate: certRegExpireDate,
      certRegistrationNote: certRegNote,
      certTechSafetyIssueDate: certTechIssueDate,
      certTechSafetyExpireDate: certTechExpireDate,
      certTechSafetyNote: certTechNote,
      certInsuranceIssueDate: certInsIssueDate,
      certInsuranceExpireDate: certInsExpireDate,
      certInsuranceNote: certInsNote,
      checklistItems: buildSynthesizedChecklist(),
      feeVerified,
      feeVerifyNote,
      checkCrewRosterMatch,
      checkTechSafetyAndEnv,
      noteTechSafetyAndEnv,
      checkCertsAndCrewQual,
      noteCertsAndCrewQual,
      checkFireAndPollution,
      noteFireAndPollution,
      checkOverloadAndPassengers,
      noteOverloadAndPassengers,
      checkBerthPositionSafe,
      crewOrDocChanged,
      crewOrDocChangedDetails: crewOrDocChanged ? crewOrDocChangedDetails : undefined,
      checkVesselDocuments: checkTechSafetyAndEnv && checkCertsAndCrewQual,
      checkCrewCertificates: checkCrewRosterMatch && checkCertsAndCrewQual,
      checkActualPassengers: checkOverloadAndPassengers,
      actualPassengerCount: actualPaxCount,
      checkCargoSafety: checkOverloadAndPassengers,
      actualCargoTons,
      checkLifeSavingEquip: checkTechSafetyAndEnv,
      actualLifeJackets,
      checkFireSafety: checkFireAndPollution,
      checkWeatherCondition: checkBerthPositionSafe,
      currentWindForce: windForce,
      currentWaveHeight: waveHeight,
      photoUrls: photos,
      conclusion,
      rejectReasonCategory: conclusion === 'INELIGIBLE' ? rejectReasonCategory : undefined,
      rejectReasonDetails: conclusion === 'INELIGIBLE' ? rejectDetails : undefined,
      notes,
    };
  };

  const hasSafetyFailure =
    !checkCrewRosterMatch ||
    !checkTechSafetyAndEnv ||
    !checkCertsAndCrewQual ||
    !checkFireAndPollution ||
    !checkOverloadAndPassengers ||
    !checkBerthPositionSafe;
  const hasAnyFailure = hasSafetyFailure || !feeVerified;

  // Kết luận kiểm tra tại bến: Cấp Xác nhận & Chuyển Sở HOẶC Không chấp thuận (Đóng hồ sơ & gửi email Chủ tàu)
  const handleConclusion = async (conclusion: 'ELIGIBLE' | 'INELIGIBLE') => {
    if (isFormReadOnly) return;
    setPermissionNotice(null);
    if (!canConcludeRole) {
      setPermissionNotice('Chỉ tài khoản Ban Quản lý Cảng (hoặc Quản trị viên) mới có quyền thực hiện nghiệp vụ này.');
      return;
    }
    if (!shiftPortValidation.allowed) {
      setPermissionNotice(shiftPortValidation.reason || 'Tài khoản không thuộc bến phụ trách của hồ sơ này.');
      return;
    }

    if (conclusion === 'ELIGIBLE' && !feeVerified) {
      setPermissionNotice('Vui lòng kiểm tra và xác nhận chứng từ nộp phí rời cảng trước khi cấp Xác nhận & gửi lên Sở.');
      return;
    }
    if (conclusion === 'ELIGIBLE' && hasSafetyFailure) {
      setPermissionNotice('Còn nội dung kiểm tra tại Mục II hoặc Mục III đánh giá "Không đạt". Nếu cần bổ sung, hãy dùng "Trả lại cho chủ tàu".');
      return;
    }

    const inspection = buildInspectionPayload(conclusion);

    setIsSubmittingReturn(true);
    try {
      const isEligible = conclusion === 'ELIGIBLE';
      const res = repository.concludePortInspection(
        selectedTrip.id,
        currentUser,
        inspection,
        isEligible
      );

      if (!res.success) {
        setPermissionNotice(res.error || 'Không thể hoàn tất kết luận kiểm tra.');
        return;
      }

      if (res.trip && isEligible) {
        void dispatchNewDossierEmailNotification({
          trip: res.trip,
          actor: currentUser,
          stage: 'PORT_APPROVED_TO_DEPT',
          isResubmission: false,
        }).catch(() => {});
      }

      setActionSuccessMsg(
        isEligible
          ? `Đã xác nhận đủ điều kiện an toàn (${res.notice?.noticeNumber || ''}) cho hồ sơ ${selectedTrip.tripNumber} và gửi thành công lên Sở Xây dựng.`
          : `Đã ghi nhận kết luận không đủ điều kiện xuất bến cho hồ sơ ${selectedTrip.tripNumber} và thông báo cho Chủ tàu.`
      );
      setViewMode('LIST');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } finally {
      setIsSubmittingReturn(false);
    }
  };

  // Mở modal trả lại cho chủ tàu (tự gợi ý lý do từ các mục chưa đạt nếu chưa nhập)
  const openReturnCaptainModal = () => {
    if (isFormReadOnly) return;
    setPermissionNotice(null);
    setReturnModalError(null);
    if (!returnReasonText.trim()) {
      const reasons: string[] = [];
      if (!feeVerified) reasons.push('Thiếu hoặc chưa khớp biên lai/mã giao dịch nộp phí rời cảng (R11)');
      if (!checkCrewRosterMatch) reasons.push('Danh sách thuyền viên khai báo chưa khớp danh bạ/thực tế');
      if (!checkCertsAndCrewQual) reasons.push('Giấy tờ tàu hoặc chứng chỉ chuyên môn thuyền viên chưa hợp lệ');
      if (!checkOverloadAndPassengers) reasons.push('Số lượng hành khách/hàng hóa không khớp hoặc vượt định mức');
      if (!checkTechSafetyAndEnv) reasons.push('Điều kiện an toàn kỹ thuật và trang bị cứu sinh chưa đạt');
      if (!checkFireAndPollution) reasons.push('Trang bị PCCC / phòng ngừa ô nhiễm môi trường chưa đảm bảo');
      if (!checkBerthPositionSafe) reasons.push('Điều kiện an toàn thời tiết / vị trí neo đậu tại cầu bến chưa đảm bảo');
      if (reasons.length > 0) {
        setReturnReasonText(reasons.join('; '));
      }
      if (!feeVerified) setReturnScope('bo_sung_chung_tu');
      else if (!checkCrewRosterMatch || !checkCertsAndCrewQual) setReturnScope('sua_thuyen_vien');
      else if (!checkOverloadAndPassengers) setReturnScope('sua_hanh_khach');
      else setReturnScope('bo_sung_chung_tu');
    }
    setShowReturnCaptainModal(true);
  };

  // Chuyển hồ sơ trực tiếp về tài khoản Chủ tàu để sửa / bổ sung (không gửi email)
  const handleReturnToCaptain = () => {
    if (isFormReadOnly) return;
    setPermissionNotice(null);
    setReturnModalError(null);
    const trimmedReason = returnReasonText.trim();
    if (!trimmedReason || trimmedReason.length < 5) {
      setReturnModalError('Vui lòng nhập lý do trả hồ sơ chi tiết (tối thiểu 5 ký tự).');
      return;
    }

    const res = repository.returnTripFromPortToCaptain(
      selectedTrip.id,
      currentUser,
      trimmedReason,
      returnScope
    );
    if (!res.success || !res.trip) {
      setReturnModalError(res.error || 'Không thể trả hồ sơ về tài khoản Chủ tàu.');
      return;
    }

    setShowReturnCaptainModal(false);
    setReturnReasonText('');
    setReturnModalError(null);
    setActionSuccessMsg(
      `Đã trả lại hồ sơ ${selectedTrip.tripNumber} về tài khoản Chủ tàu (${selectedTrip.captainName}). Lý do: "${trimmedReason}".`
    );
    setViewMode('LIST');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Gửi lại Sở Xây dựng sau khi xử lý TRA_BQL_CANG
  const handleResubmitToDept = () => {
    if (isFormReadOnly) return;
    setPermissionNotice(null);
    if (hasSafetyFailure || !feeVerified) {
      setPermissionNotice('Vui lòng đảm bảo các mục kiểm tra đạt yêu cầu trước khi gửi lại Sở Xây dựng.');
      return;
    }
    const payload = buildInspectionPayload('ELIGIBLE');
    const res = repository.resubmitFromPortToDept(
      selectedTrip.id,
      currentUser,
      payload,
      notes || 'Ban Quản lý Cảng đã bổ sung đầy đủ thông tin và gửi lại Sở.'
    );
    if (!res.success) {
      setPermissionNotice(res.error || 'Không thể gửi lại Sở Xây dựng.');
      return;
    }
    if (res.trip) {
      void dispatchNewDossierEmailNotification({
        trip: res.trip,
        actor: currentUser,
        stage: 'PORT_APPROVED_TO_DEPT',
        isResubmission: true,
      }).catch(() => {});
    }
    setActionSuccessMsg(
      `Đã cập nhật kết quả kiểm tra và gửi lại hồ sơ ${selectedTrip.tripNumber} lên Sở Xây dựng.`
    );
    setViewMode('LIST');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Xác nhận cập bến dự phòng (khi Biên phòng bến đến vắng mặt)
  const handleFallbackArrivalConfirm = (tripId: string) => {
    const res = repository.confirmVesselArrival(
      tripId,
      currentUser,
      'Ban Quản lý Cảng bến đến xác nhận cập bến an toàn (dự phòng)'
    );
    if (!res.success) {
      setPermissionNotice(res.error || 'Không thể xác nhận cập bến.');
      return;
    }
    setActionSuccessMsg(`Đã xác nhận tàu cập bến an toàn (${res.trip?.vesselName}).`);
  };

  const previewTrip = {
    ...selectedTrip,
    portInspection:
      isFormReadOnly && selectedTrip.portInspection
        ? selectedTrip.portInspection
        : buildInspectionPayload(hasAnyFailure ? 'INELIGIBLE' : 'ELIGIBLE'),
  };

  return (
    <div className="w-full mx-auto space-y-5 transition-all duration-300">
      {/* Tiêu đề & Điều hướng quay lại danh sách */}
      <CoastalPageHero
        title={`Xử lý hồ sơ ${selectedTrip.tripNumber} — ${selectedTrip.vesselName}`}
        subtitle="Kiểm tra thực tế tại bến để cấp XÁC NHẬN KẾT QUẢ KIỂM TRA THỰC TẾ VỀ ĐIỀU KIỆN AN TOÀN PHƯƠNG TIỆN VÀ CÁC ĐIỀU KIỆN KHÁC THEO QUY ĐỊNH."
        icon={<ClipboardCheck className="w-7 h-7" />}
        stackRightContent
        badge={
          <div className="flex flex-wrap items-center gap-2">
            <span className="px-2.5 py-0.5 rounded-full bg-[#f4cf47] text-[#072b61] text-[10px] font-black uppercase">
              Phụ lục 01 • Định mức {adminConfig.bqlProcessingSlaMinutes} phút
            </span>
            <span className="text-[11px] text-blue-100 font-semibold">
              {assignedPortName}
            </span>
          </div>
        }
        rightContent={
          <div className="flex flex-wrap items-center gap-2 w-full max-w-full min-w-0">
            <button
              type="button"
              onClick={handleBackToList}
              className="px-3.5 py-2 bg-white/15 hover:bg-white/25 text-white border border-white/30 rounded-full text-xs font-extrabold flex items-center gap-1.5 transition cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Danh sách hồ sơ</span>
            </button>

            <div className="w-full sm:w-[270px] max-w-full px-3 py-2 border border-white/30 rounded-full bg-white shadow-xs">
              <SearchableSelect
                value={selectedTripId}
                onChange={(val) => setSelectedTripId(val)}
                ariaLabel="Chuyển nhanh hồ sơ kiểm tra tại bến"
                searchPlaceholder="Tìm mã hồ sơ, tên tàu, số đăng ký..."
                options={prioritizedBqlList.map(({ trip: t }) => {
                  const stInfo = getStatusInfo(t.status);
                  const isInBqlQueue = isBqlQueueStatus(t.status);
                  return {
                    value: t.id,
                    label: `${t.tripNumber} - ${t.vesselName} (${stInfo.label})`,
                    subLabel: `${t.vesselRegNumber} • ${t.routeName} • ${t.passengerCount} khách`,
                    badgeText: isInBqlQueue ? stInfo.label : undefined,
                    isHighlighted: isInBqlQueue,
                    searchText: `${t.tripNumber} ${t.vesselName} ${t.vesselRegNumber} ${t.captainName} ${t.routeName}`,
                  };
                })}
              />
            </div>

            <button
              type="button"
              onClick={() => setShowPreviewModal(true)}
              className="px-3.5 py-2 bg-white hover:bg-blue-50 text-[#072b61] rounded-full text-xs font-extrabold flex items-center gap-1.5 transition cursor-pointer shadow-xs"
            >
              <Eye className="w-4 h-4 text-[#0d62e8]" />
              <span>Xem / In Biên bản (A4)</span>
            </button>

            {canonicalStatus && BQL_ISSUED_PERMIT_STATUSES.includes(canonicalStatus) && (
              <button
                type="button"
                onClick={() => setPermitViewerTrip(selectedTrip)}
                className="px-3.5 py-2 bg-emerald-500 hover:bg-emerald-600 text-white rounded-full text-xs font-extrabold flex items-center gap-1.5 transition cursor-pointer shadow-xs"
              >
                <FileCheck2 className="w-4 h-4" />
                <span>Xem Giấy phép đã phát hành</span>
              </button>
            )}
          </div>
        }
      />

      {/* ĐỒNG HỒ BQL CẢNG 60 PHÚT & TRẠNG THÁI CA TRỰC */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {bqlClock && (
          <div
            className={`p-3.5 rounded-2xl border flex flex-col md:flex-row lg:flex-col xl:flex-row md:items-center lg:items-stretch xl:items-center justify-between gap-2.5 md:gap-3 lg:gap-2.5 xl:gap-3 text-xs ${
              bqlClock.isRed
                ? 'bg-rose-50 border-rose-300 text-rose-950'
                : bqlClock.isAmber
                ? 'bg-amber-50 border-amber-300 text-amber-950'
                : 'bg-blue-50/70 border-blue-200 text-blue-950'
            }`}
          >
            <div className="flex items-start md:items-center lg:items-start xl:items-center gap-2.5 min-w-0">
              <Clock className={`w-5 h-5 shrink-0 mt-0.5 md:mt-0 lg:mt-0.5 xl:mt-0 ${bqlClock.isRed ? 'text-rose-600' : bqlClock.isAmber ? 'text-amber-600' : 'text-blue-600'}`} />
              <div className="min-w-0">
                <p className="font-black uppercase text-[11px] leading-snug">
                  Đồng hồ xử lý BQL Cảng (Định mức {adminConfig.bqlProcessingSlaMinutes} phút)
                </p>
                <p className="text-[11px] opacity-90 leading-relaxed">
                  Tổng: <strong className="tabular-nums">{formatMetric1(bqlClock.rawMinutes)}p</strong> • Tạm dừng:{' '}
                  <strong className="tabular-nums">{formatMetric1(bqlClock.pausedMinutes)}p</strong> • Trạng thái:{' '}
                  <strong>
                    {bqlClock.isCompleted ? 'Đã chốt' : bqlClock.isPaused ? 'Đang tạm dừng' : 'Đang đếm giờ'}
                  </strong>
                  {bqlClock.isRed && bqlClock.overdueMinutes > 0 && (
                    <span className="ml-1 font-black text-rose-700">
                      • Quá hạn +{bqlClock.overdueMinutes} phút
                    </span>
                  )}
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end md:block lg:flex xl:block pt-2 md:pt-0 lg:pt-2 xl:pt-0 border-t md:border-t-0 lg:border-t xl:border-t-0 border-current/10 text-right shrink-0">
              <span className="text-lg font-black tabular-nums">
                {formatMetric1(bqlClock.netMinutes)} / {adminConfig.bqlProcessingSlaMinutes}p
              </span>
            </div>
          </div>
        )}

        <div
          className={`p-3.5 rounded-2xl border flex flex-col md:flex-row lg:flex-col xl:flex-row md:items-center lg:items-stretch xl:items-center justify-between gap-2.5 md:gap-3 lg:gap-2.5 xl:gap-3 text-xs ${
            shiftPortValidation.allowed
              ? 'bg-emerald-50/70 border-emerald-200 text-emerald-950'
              : 'bg-amber-50 border-amber-300 text-amber-950'
          }`}
        >
          <div className="flex items-start md:items-center lg:items-start xl:items-center gap-2.5 min-w-0">
            {shiftPortValidation.allowed ? (
              <ShieldCheck className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5 md:mt-0 lg:mt-0.5 xl:mt-0" />
            ) : (
              <Lock className="w-5 h-5 text-amber-700 shrink-0 mt-0.5 md:mt-0 lg:mt-0.5 xl:mt-0" />
            )}
            <div className="min-w-0">
              <p className="font-black uppercase text-[11px] leading-snug">
                Kiểm tra Quyền &amp; Bến phụ trách ({selectedTrip.departurePortName})
              </p>
              <p className="text-[11px] leading-relaxed">
                {shiftPortValidation.allowed
                  ? `Hợp lệ • Đủ quyền xử lý${shiftPortValidation.shift ? ` • ${shiftPortValidation.shift.shiftName}` : ''} (${currentUser.fullName})`
                  : shiftPortValidation.reason || 'Tài khoản khác bến phụ trách — Chỉ xem.'}
              </p>
            </div>
          </div>
          {(() => {
            const stInfo = getStatusInfo(selectedTrip.status);
            return (
              <div className="flex flex-wrap items-center justify-between md:justify-end lg:justify-between xl:justify-end gap-2 pt-2 md:pt-0 lg:pt-2 xl:pt-0 border-t md:border-t-0 lg:border-t xl:border-t-0 border-current/10 shrink-0">
                <span className="text-[11px] font-bold opacity-75 md:hidden lg:inline xl:hidden">
                  Trạng thái hồ sơ:
                </span>
                <span
                  className={`inline-flex items-center justify-center px-3 py-1 rounded-full text-[11px] font-extrabold leading-tight text-center border shadow-[0_1px_2px_rgba(15,23,42,0.05)] ${stInfo.badgeBg} ${stInfo.badgeText} ${stInfo.badgeBorder}`}
                >
                  {stInfo.label}
                </span>
              </div>
            );
          })()}
        </div>
      </div>

      {/* Tàu ĐÃ XUẤT BẾN đang chờ xác nhận cập bến (chỉ hiển thị cho ADMIN dự phòng; PORT_STAFF chỉ làm nhiệm vụ kiểm tra tại bến) */}
      {currentUser.role === 'ADMIN' && arrivingTrips.length > 0 && (
        <div className="p-3.5 bg-teal-50/70 border border-teal-200 rounded-2xl space-y-2 text-xs">
          <p className="font-black text-teal-950 uppercase text-[11px] flex items-center gap-1.5">
            <Anchor className="w-4 h-4 text-teal-700" />
            Tàu đang hành trình đến bến ({arrivingTrips.length} chuyến — BQL Cảng xác nhận cập bến dự phòng nếu BP bến đến vắng)
          </p>
          <div className="flex flex-wrap gap-2">
            {arrivingTrips.map((at) => (
              <div
                key={at.id}
                className="px-3 py-2 bg-white border border-teal-200 rounded-xl flex items-center gap-3"
              >
                <div>
                  <span className="font-bold text-slate-900">{at.vesselName}</span>{' '}
                  <span className="text-slate-500">({at.tripNumber} → {at.arrivalPortName})</span>
                </div>
                <button
                  type="button"
                  onClick={() => handleFallbackArrivalConfirm(at.id)}
                  className="px-2.5 py-1 bg-teal-600 hover:bg-teal-700 text-white rounded-lg text-[11px] font-bold cursor-pointer"
                >
                  Xác nhận đã cập bến
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {actionSuccessMsg && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-300 rounded-2xl flex items-center justify-between gap-2 text-xs text-emerald-900 font-bold">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{actionSuccessMsg}</span>
          </div>
          <button type="button" onClick={() => setActionSuccessMsg(null)} className="cursor-pointer px-1">
            ✕
          </button>
        </div>
      )}

      {permissionNotice && (
        <div className="p-3.5 bg-red-50 border border-red-300 rounded-2xl flex items-center justify-between gap-2 text-xs text-red-900 font-semibold">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
            <span>{permissionNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setPermissionNotice(null)}
            className="text-red-600 hover:text-red-900 cursor-pointer font-bold px-1.5"
          >
            ✕
          </button>
        </div>
      )}

      {canonicalStatus === 'TRA_BQL_CANG' && selectedTrip.lastReturnInfo && (
        <div className="p-4 bg-amber-50 border-2 border-amber-300 rounded-2xl flex items-start gap-3 text-xs text-amber-950">
          <RotateCcw className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-black uppercase text-amber-900">
              Phòng ATGT (Sở Xây dựng) xác định sai sót thuộc BQL Cảng — Trả hồ sơ về rà soát lại
            </p>
            {selectedTrip.lastReturnInfo.phamVi && (
              <p className="text-[11px] font-bold text-amber-800">
                Nhóm sai sót: {getReturnScopeLabel(selectedTrip.lastReturnInfo.phamVi)}
              </p>
            )}
            <p>
              Lý do: <strong>{selectedTrip.lastReturnInfo.lyDo}</strong> • Chuyên viên trả:{' '}
              {selectedTrip.lastReturnInfo.nguoiTraTen || selectedTrip.lastReturnInfo.traBoiName} (
              {formatDateTime(selectedTrip.lastReturnInfo.thoiDiem)})
            </p>
            <p className="text-[11px] text-amber-800">
              Sau khi cập nhật kết quả kiểm tra tại bến (Phụ lục 01), nhấn <strong>"Gửi lại Sở Xây dựng →"</strong> để chuyển lại hồ sơ (hoặc chọn <strong>"Trả Chủ tàu bổ sung"</strong> nếu cần Chủ tàu điều chỉnh hồ sơ gốc).
            </p>
          </div>
        </div>
      )}

      {/* BIỂU MẪU XÁC NHẬN KẾT QUẢ KIỂM TRA THỰC TẾ */}
      <div className="bg-white/95 p-5 sm:p-6 rounded-[20px] sm:rounded-[24px] border border-[#dce8f7] shadow-[0_12px_32px_-12px_rgba(10,60,130,0.12)] space-y-6 text-xs">
        {/* Tiêu đề biểu mẫu chính thức (Header của phiếu xử lý) */}
        <header className="-mx-5 sm:-mx-6 -mt-5 sm:-mt-6 px-5 sm:px-6 py-4 rounded-t-[20px] sm:rounded-t-[24px] bg-gradient-to-r from-[#dff2f2] via-[#eaf6f7] to-[#e4effc] border-b border-[#bdd8e0] text-center space-y-1">
          <p className="text-[10px] font-extrabold uppercase tracking-wider text-[#0f766e]">
            Ban Quản lý Cảng tỉnh Quảng Ngãi • Phụ lục 01
          </p>
          <h2 className="text-sm sm:text-base font-black uppercase leading-snug text-[#072b61]">
            XÁC NHẬN KẾT QUẢ KIỂM TRA THỰC TẾ VỀ ĐIỀU KIỆN AN TOÀN PHƯƠNG TIỆN VÀ CÁC ĐIỀU KIỆN KHÁC THEO QUY ĐỊNH
          </h2>
          <p className="text-[11px] text-slate-600 font-medium">
            {isFormReadOnly
              ? isSubmittedToDept
                ? 'Hồ sơ đã được gửi lên Sở Xây dựng — Nhóm tài khoản Ban Quản lý Cảng chỉ được xem lại, không được chỉnh sửa.'
                : 'Biểu mẫu đang ở chế độ chỉ xem, không thể chỉnh sửa.'
              : 'Hoàn tất đánh giá các mục kiểm tra bên dưới: Đạt yêu cầu sẽ gửi lên Sở Xây dựng; Chưa đạt sẽ trả lại hồ sơ về tài khoản Chủ tàu để bổ sung.'}
          </p>
        </header>

        {isFormReadOnly && (
          <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 flex items-start gap-2.5 text-xs">
            <Lock className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-semibold leading-snug">
                {isSubmittedToDept
                  ? `Hồ sơ ${selectedTrip.tripNumber} đã được gửi lên Sở Xây dựng (${getStatusInfo(selectedTrip.status).label}). Tài khoản Ban Quản lý Cảng chỉ được xem lại thông tin, không được chỉnh sửa.`
                  : !isActionableStatus
                  ? `Hồ sơ ${selectedTrip.tripNumber} đang ở trạng thái "${getStatusInfo(selectedTrip.status).label}" — chế độ chỉ xem, không được chỉnh sửa.`
                  : shiftPortValidation.reason || 'Tài khoản chỉ có quyền xem hồ sơ này, không được chỉnh sửa.'}
              </p>
              {(() => {
                const pi = selectedTrip.portInspection;
                const procName =
                  pi?.inspectorName ||
                  selectedTrip.approvalNotice?.inspectorName ||
                  selectedTrip.approvalNotice?.issuerName ||
                  (selectedTrip.lastReturnInfo?.benTra === 'BQL_CANG'
                    ? selectedTrip.lastReturnInfo.nguoiTraTen || selectedTrip.lastReturnInfo.traBoiName
                    : undefined);
                const procId =
                  pi?.inspectorId ||
                  selectedTrip.approvalNotice?.issuerId ||
                  (selectedTrip.lastReturnInfo?.benTra === 'BQL_CANG'
                    ? selectedTrip.lastReturnInfo.nguoiTraId || selectedTrip.lastReturnInfo.traBoiId
                    : undefined);
                const matchedUser = procId
                  ? repository.getUserById(procId)
                  : undefined;
                const procAccount =
                  pi?.inspectorAccount ||
                  pi?.inspectorEmail ||
                  pi?.inspectorUsername ||
                  selectedTrip.approvalNotice?.inspectorAccount ||
                  selectedTrip.approvalNotice?.issuerAccount ||
                  (selectedTrip.lastReturnInfo?.benTra === 'BQL_CANG'
                    ? selectedTrip.lastReturnInfo.nguoiTraTaiKhoan || selectedTrip.lastReturnInfo.traBoiAccount
                    : undefined) ||
                  matchedUser?.email ||
                  matchedUser?.username;
                const procTime = pi?.inspectedAt || selectedTrip.approvalNotice?.issuedAt || selectedTrip.lastReturnInfo?.thoiDiem;
                if (!procName && !procAccount) return null;
                return (
                  <p className="text-[11px] text-amber-900">
                    Người xử lý BQL Cảng: <strong>{procName || 'Cán bộ BQL Cảng'}</strong>
                    {procAccount && (
                      <>
                        {' '}• Tài khoản: <strong className="font-mono">{procAccount}</strong>
                      </>
                    )}
                    {procTime && ` • Thời điểm: ${formatDateTime(procTime)}`}
                  </p>
                );
              })()}
            </div>
          </div>
        )}

        {/* Thông tin chung phương tiện & hồ sơ Chủ tàu gửi lên (Chỉ xem — không chỉnh sửa) */}
        <div className="rounded-2xl border border-[#cde0e6] overflow-hidden bg-white shadow-2xs">
          <div className="px-4 py-3 bg-gradient-to-r from-[#eaf4f4] via-[#f2f8f9] to-[#f8fafc] border-b border-[#cfe0e6] border-l-4 border-l-[#0f766e] flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-black text-xs uppercase tracking-wider flex items-center gap-2 text-[#0f3d4c]">
              <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-[#0f766e] text-white shadow-2xs shrink-0">
                <Ship className="w-3.5 h-3.5" />
              </span>
              <span>Thông tin phương tiện &amp; hồ sơ Chủ tàu gửi lên</span>
            </h2>
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#0f3d4c]">
              <ShieldCheck className="w-3.5 h-3.5 text-[#0f766e] shrink-0" />
              <span>Nhân viên kiểm tra: {currentUser.fullName}</span>
            </span>
          </div>

          <div className="p-4 bg-[#f4f8ff] space-y-3">
            <div className="flex flex-wrap justify-between items-center gap-2 pb-2.5 border-b border-[#d3e2f7]">
              <div>
                <p className="font-black text-sm text-slate-900">
                  Phương tiện: {selectedTrip.vesselName} ({selectedTrip.vesselRegNumber})
                </p>
                <p className="text-slate-600 text-[11px] mt-0.5">
                  Chủ tàu: <strong className="text-slate-800">{selectedVessel?.ownerName || selectedTrip.captainName}</strong> • Tuyến:{' '}
                  <strong className="text-slate-800">{selectedTrip.routeName}</strong> • Giờ dự kiến:{' '}
                  <strong className="text-slate-800">{formatDateTime(selectedTrip.scheduledDepartureTime)}</strong>
                </p>
              </div>
              <div className="text-right">
                <p className="text-slate-600 text-[11px] font-semibold">
                  {currentUser.department || 'Ban Quản lý Cảng tỉnh Quảng Ngãi'}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="p-2.5 rounded-xl bg-white border border-[#dce8f7]">
                <span className="block text-[11px] font-semibold text-slate-500">
                  Loại hoạt động tại cảng/bến
                </span>
                <p className="font-bold text-slate-900 mt-0.5">
                  {movementDirection === 'ARRIVAL' ? 'Đến cảng, bến' : 'Rời cảng, bến'}
                </p>
              </div>
              <div className="p-2.5 rounded-xl bg-white border border-[#dce8f7]">
                <span className="block text-[11px] font-semibold text-slate-500">Quốc tịch</span>
                <p className="font-bold text-slate-900 mt-0.5">{nationality || 'Việt Nam'}</p>
              </div>
              <div className="p-2.5 rounded-xl bg-white border border-[#dce8f7]">
                <span className="block text-[11px] font-semibold text-slate-500">Công suất máy (CV)</span>
                <p className="font-bold text-slate-900 mt-0.5">{enginePowerCv} CV</p>
              </div>
              <div className="p-2.5 rounded-xl bg-white border border-[#dce8f7]">
                <span className="block text-[11px] font-semibold text-slate-500">DWT (Tấn)</span>
                <p className="font-bold text-slate-900 mt-0.5">{deadweightTons} tấn</p>
              </div>
            </div>
          </div>
        </div>

        {/* MỤC I: HỒ SƠ GIẤY TỜ, TÀI LIỆU CỦA TÀU */}
        {(() => {
          const uploadedDocs = selectedTrip.uploadedDocuments || [];

          const regValidity = getCertValidityInfo(certRegExpireDate, true);
          const techValidity = getCertValidityInfo(certTechExpireDate, false);
          const insValidity = getCertValidityInfo(certInsExpireDate, false);

          const certRows = [
            {
              stt: 1,
              tab: 'REGISTRATION' as CertDetailTab,
              title: 'GCN đăng ký PTTNĐ',
              certNo:
                selectedVessel?.registryCertNo ||
                `ĐK-${selectedTrip.vesselRegNumber.replace('-', '/')}`,
              issueDate: certRegIssueDate,
              expireDate: certRegExpireDate,
              validity: regValidity,
            },
            {
              stt: 2,
              tab: 'TECH_SAFETY' as CertDetailTab,
              title: 'GCN ATKT và BVMT PTTNĐ',
              certNo: `ATKT-${selectedTrip.vesselRegNumber}/${(certTechIssueDate || '2025').slice(0, 4)}`,
              issueDate: certTechIssueDate,
              expireDate: certTechExpireDate,
              validity: techValidity,
            },
            {
              stt: 3,
              tab: 'INSURANCE' as CertDetailTab,
              title: 'GCN Bảo hiểm TN dân sự',
              certNo: `BH-TNDS-${(certInsIssueDate || '2026').slice(0, 4)}/${selectedTrip.vesselRegNumber.replace('QNg-', '')}`,
              issueDate: certInsIssueDate,
              expireDate: certInsExpireDate,
              validity: insValidity,
            },
          ];

          return (
            <div className="rounded-2xl border border-[#cde0e6] overflow-hidden bg-white shadow-2xs">
              <div className="px-4 py-3 bg-gradient-to-r from-[#eaf4f4] via-[#f2f8f9] to-[#f8fafc] border-b border-[#cfe0e6] border-l-4 border-l-[#0f766e] flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-black text-xs uppercase tracking-wider text-[#0f3d4c] flex items-center gap-2">
                  <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-[#0f766e] text-white font-black text-xs shadow-2xs">
                    I
                  </span>
                  <span>Hồ sơ giấy tờ, tài liệu của tàu ({selectedTrip.vesselRegNumber})</span>
                </h2>
                <button
                  type="button"
                  onClick={() => setCertDetailTab('ALL_DOCS')}
                  className="px-3 py-1.5 bg-white hover:bg-teal-50 text-[#0f3d4c] border border-[#b5d4dc] rounded-lg text-[11px] font-bold flex items-center gap-1.5 transition cursor-pointer shadow-2xs"
                >
                  <Paperclip className="w-3.5 h-3.5 text-[#0f766e]" />
                  <span>
                    Đọc tài liệu đính kèm &amp; Chứng chỉ TV ({uploadedDocs.length} tệp • {selectedTrip.crewMembers.length} TV)
                  </span>
                </button>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead className="bg-[#d9e8fc] text-[#07244d] text-[11px] font-bold uppercase border-b border-[#bdd5f6]">
                    <tr>
                      <th className="py-2.5 px-3 w-12 text-center">STT</th>
                      <th className="py-2.5 px-3 min-w-[220px]">Tên giấy chứng nhận</th>
                      <th className="py-2.5 px-3 w-36">Ngày cấp</th>
                      <th className="py-2.5 px-3 w-40">Ngày hết hạn</th>
                      <th className="py-2.5 px-3 w-36 text-right">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#d3e2f7]">
                    {certRows.map((row, idx) => {
                      const rowBgClass = row.validity.isExpired
                        ? idx % 2 === 0
                          ? 'bg-red-50/55 hover:bg-red-100/60'
                          : 'bg-red-100/60 hover:bg-red-100/75'
                        : idx % 2 === 0
                        ? 'bg-white hover:bg-blue-50/70'
                        : 'bg-[#eaf2fc] hover:bg-[#dceafb]';
                      return (
                        <tr key={row.stt} className={`transition-colors ${rowBgClass}`}>
                          <td className="py-3 px-3 text-center font-bold text-slate-700 align-top">
                            {row.stt}
                          </td>
                          <td className="py-3 px-3 align-top">
                            <p className="font-bold text-slate-900">{row.title}</p>
                            <span className="text-[11px] font-mono text-slate-600 block mt-0.5">
                              Số GCN: {row.certNo}
                            </span>
                          </td>
                          <td className="py-3 px-3 align-top font-semibold text-slate-800 whitespace-nowrap">
                            {row.issueDate ? formatViDate(row.issueDate) : '---'}
                          </td>
                          <td className="py-3 px-3 align-top font-semibold text-slate-900 whitespace-nowrap">
                            {row.expireDate ? formatViDate(row.expireDate) : 'Không thời hạn'}
                          </td>
                          <td className="py-3 px-3 align-top text-right">
                            <button
                              type="button"
                              onClick={() => setCertDetailTab(row.tab)}
                              className="px-3 py-1.5 bg-white hover:bg-teal-50 text-teal-900 border border-teal-300 rounded-lg text-[11px] font-bold inline-flex items-center gap-1.5 transition cursor-pointer shadow-2xs"
                            >
                              <Eye className="w-3.5 h-3.5 text-teal-700" />
                              <span>Chi tiết</span>
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          );
        })()}

        {/* MỤC II: CÔNG TÁC KIỂM TRA ĐIỀU KIỆN AN TOÀN CỦA PHƯƠNG TIỆN THEO QUY ĐỊNH (PHỤ LỤC 01) */}
        <div className="rounded-2xl border border-[#cde0e6] overflow-hidden bg-white shadow-2xs">
          <div className="px-4 py-3 bg-gradient-to-r from-[#eaf4f4] via-[#f2f8f9] to-[#f8fafc] border-b border-[#cfe0e6] border-l-4 border-l-[#0f766e] flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-black text-xs uppercase tracking-wider text-[#0f3d4c] flex items-center gap-2">
              <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-[#0f766e] text-white font-black text-xs shadow-2xs">
                II
              </span>
              <span>Công tác kiểm tra điều kiện an toàn của phương tiện theo quy định</span>
            </h2>
            <span className="text-[11px] text-slate-600 italic">
              Đánh dấu [X] vào kết quả đối chiếu, kiểm tra
            </span>
          </div>

          <div className="divide-y divide-[#d3e2f7]">
            {/* Dòng 1 (lẻ): Đối chiếu danh sách thuyền viên */}
            <div
              className={`p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 transition-colors ${
                !checkCrewRosterMatch ? 'bg-red-50/75' : 'bg-white'
              }`}
            >
              <div>
                <p className="font-bold text-slate-900">
                  Đối chiếu danh sách thuyền viên với danh bạ thuyền viên
                </p>
                <p className="text-[11px] text-slate-600">
                  Kiểm tra thực tế thuyền trưởng, máy trưởng, thủy thủ trên tàu khớp danh sách khai báo và danh bạ thuyền viên
                </p>
              </div>
              <div className="flex gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={isFormReadOnly}
                  onClick={() => setCheckCrewRosterMatch(true)}
                  className={`px-3 py-1.5 rounded-lg font-bold transition ${
                    isFormReadOnly ? 'cursor-not-allowed' : 'cursor-pointer'
                  } ${
                    checkCrewRosterMatch
                      ? 'bg-emerald-600 text-white'
                      : isFormReadOnly
                      ? 'bg-slate-200/70 text-slate-400'
                      : 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                  }`}
                >
                  [X] Đạt
                </button>
                <button
                  type="button"
                  disabled={isFormReadOnly}
                  onClick={() => setCheckCrewRosterMatch(false)}
                  className={`px-3 py-1.5 rounded-lg font-bold transition ${
                    isFormReadOnly ? 'cursor-not-allowed' : 'cursor-pointer'
                  } ${
                    !checkCrewRosterMatch
                      ? 'bg-red-600 text-white'
                      : isFormReadOnly
                      ? 'bg-slate-200/70 text-slate-400'
                      : 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                  }`}
                >
                  [X] Không đạt
                </button>
              </div>
            </div>

            {/* 4 nội dung kiểm tra điều kiện an toàn theo Phụ lục 01 (dòng 2 -> 5 xen kẽ chẵn lẻ) */}
            {(
              [
                {
                  num: 1,
                  label: 'Các điều kiện an toàn kỹ thuật và bảo vệ môi trường của tàu thuyền theo quy định',
                  checked: checkTechSafetyAndEnv,
                  setChecked: setCheckTechSafetyAndEnv,
                  note: noteTechSafetyAndEnv,
                  setNote: setNoteTechSafetyAndEnv,
                },
                {
                  num: 2,
                  label:
                    'Giấy chứng nhận đăng ký, giấy chứng nhận an toàn kỹ thuật và bảo vệ môi trường, giấy chứng nhận khả năng chuyên môn, chứng chỉ chuyên môn thuyền viên, người lái phương tiện thủy nội địa của tàu thuyền, thuyền viên, người lái phương tiện.',
                  checked: checkCertsAndCrewQual,
                  setChecked: setCheckCertsAndCrewQual,
                  note: noteCertsAndCrewQual,
                  setNote: setNoteCertsAndCrewQual,
                },
                {
                  num: 3,
                  label: 'Việc thực hiện các quy định về phòng, chống cháy, nổ, phòng ngừa ô nhiễm môi trường',
                  checked: checkFireAndPollution,
                  setChecked: setCheckFireAndPollution,
                  note: noteFireAndPollution,
                  setNote: setNoteFireAndPollution,
                },
                {
                  num: 4,
                  label:
                    'Việc thực hiện chở hàng hóa độc hại, nguy hiểm, hàng hóa vượt quá tải trọng cho phép; việc hành khách lên tàu thuyền quá số lượng theo quy định',
                  checked: checkOverloadAndPassengers,
                  setChecked: setCheckOverloadAndPassengers,
                  note: noteOverloadAndPassengers,
                  setNote: setNoteOverloadAndPassengers,
                },
              ] as const
            ).map((row) => {
              const isEvenRow = row.num % 2 === 1;
              return (
                <div
                  key={row.num}
                  className={`p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 transition-colors ${
                    !row.checked
                      ? isEvenRow
                        ? 'bg-red-100/65'
                        : 'bg-red-50/70'
                      : isEvenRow
                      ? 'bg-[#eaf2fc]'
                      : 'bg-white'
                  }`}
                >
                  <div className="flex-1 space-y-1.5">
                    <p className="font-bold text-slate-900 leading-relaxed">
                      {row.num}. {row.label}
                    </p>
                    <input
                      type="text"
                      value={row.note}
                      disabled={isFormReadOnly}
                      readOnly={isFormReadOnly}
                      onChange={(e) => row.setNote(e.target.value)}
                      placeholder={isFormReadOnly ? 'Không có ghi chú' : 'Ghi chú kiểm tra mục này (nếu có)...'}
                      className="w-full sm:max-w-lg px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white text-slate-900 placeholder:text-slate-400 text-[11px] focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:cursor-default disabled:text-slate-800"
                    />
                  </div>
                  <div className="flex gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={isFormReadOnly}
                      onClick={() => row.setChecked(true)}
                      className={`px-3 py-1.5 rounded-lg font-bold transition ${
                        isFormReadOnly ? 'cursor-not-allowed' : 'cursor-pointer'
                      } ${
                        row.checked
                          ? 'bg-emerald-600 text-white'
                          : isFormReadOnly
                          ? 'bg-slate-200/70 text-slate-400'
                          : 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                      }`}
                    >
                      [X] Đạt
                    </button>
                    <button
                      type="button"
                      disabled={isFormReadOnly}
                      onClick={() => row.setChecked(false)}
                      className={`px-3 py-1.5 rounded-lg font-bold transition ${
                        isFormReadOnly ? 'cursor-not-allowed' : 'cursor-pointer'
                      } ${
                        !row.checked
                          ? 'bg-red-600 text-white'
                          : isFormReadOnly
                          ? 'bg-slate-200/70 text-slate-400'
                          : 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                      }`}
                    >
                      [X] Không đạt
                    </button>
                  </div>
                </div>
              );
            })}

            {/* Dòng 6 (chẵn): Đối chiếu chứng từ nộp phí, lệ phí rời cảng/bến (R11) */}
            {(() => {
              const allUploadedDocs = selectedTrip.uploadedDocuments || [];
              const hasAttachmentSource = (d: { previewUrl?: string; storageKey?: string; serverUrl?: string }) =>
                Boolean(d.previewUrl?.trim() || d.storageKey?.trim() || d.serverUrl?.trim());
              const rawFeeDocs = allUploadedDocs.filter((d) => d.category === 'FEE_RECEIPT');
              const receiptKeywordRegex =
                /bi[eê]n\s*lai|bienlai|receipt|l[eệ]\s*ph[ií]|lephi|phi\s*r[oờ]i|chuy[eể]n\s*kho[aả]n|uy\s*nhiem|\bunc\b|\br11\b/i;
              const fallbackOtherFeeDocs = rawFeeDocs.some(hasAttachmentSource)
                ? []
                : allUploadedDocs.filter(
                    (d) =>
                      d.category === 'OTHER' &&
                      hasAttachmentSource(d) &&
                      receiptKeywordRegex.test(`${d.fileName || ''} ${d.categoryName || ''} ${d.note || ''}`)
                  );
              const combinedFeeDocs = [...rawFeeDocs, ...fallbackOtherFeeDocs];
              // Ưu tiên tệp có ảnh/PDF thực tế (mới nhất lên đầu), không để bản ghi mẫu không có tệp che khuất ảnh Chủ tàu tải lên
              const feeReceiptDocs = [
                ...combinedFeeDocs.filter(hasAttachmentSource).reverse(),
                ...combinedFeeDocs.filter((d) => !hasAttachmentSource(d)),
              ];
              const primaryFeeDoc = feeReceiptDocs[0];
              const openFeeReceiptPreview = (doc = primaryFeeDoc) => {
                setPreviewDocModal({
                  title: doc?.categoryName || 'Biên lai nộp phí, lệ phí rời cảng, bến (R11)',
                  badgeText: doc?.fileType || 'Quy tắc R11',
                  fileName: doc?.fileName,
                  fileType: doc?.fileType,
                  fileSize: doc?.fileSize,
                  uploadedAt: doc?.uploadedAt,
                  note: doc?.note,
                  previewUrl: doc?.previewUrl,
                  storageKey: doc?.storageKey,
                  serverUrl: doc?.serverUrl,
                  tripNumber: selectedTrip.tripNumber,
                  docId: doc?.id,
                  docCategory: doc?.category || 'FEE_RECEIPT',
                  emptyTitle: doc?.fileName
                    ? `Không tìm thấy ảnh/PDF của biên lai: ${doc.fileName}`
                    : 'Hồ sơ chưa có ảnh hoặc tệp PDF biên lai nộp phí',
                  emptyDescription: doc?.fileName
                    ? 'Tệp biên lai này được tạo trước khi bật đồng bộ ảnh đa thiết bị hoặc chưa có dữ liệu ảnh gốc. Nếu cần kiểm tra bản ảnh, đề nghị Chủ tàu tải lại ảnh biên lai ở Bước 5.'
                    : selectedTrip.feeTransactionCode
                    ? `Chủ tàu chỉ khai báo mã giao dịch (${selectedTrip.feeTransactionCode}) và chưa đính kèm ảnh chụp biên lai.`
                    : 'Chủ tàu chưa tải lên ảnh chụp/PDF biên lai và chưa nhập mã giao dịch nộp phí.',
                  metadata: [
                    { label: 'Mã hồ sơ', value: selectedTrip.tripNumber },
                    { label: 'Phương tiện', value: `${selectedTrip.vesselName} (${selectedTrip.vesselRegNumber})` },
                    { label: 'Mã giao dịch (R11)', value: selectedTrip.feeTransactionCode || 'Chưa nhập' },
                    { label: 'Tuyến / Bến rời', value: `${selectedTrip.departurePortName} → ${selectedTrip.arrivalPortName}` },
                  ],
                });
              };

              return (
                <div
                  className={`p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 transition-colors ${
                    !feeVerified ? 'bg-red-100/65' : 'bg-[#eaf2fc]'
                  }`}
                >
                  <div className="space-y-1 flex-1">
                    <p className="font-bold text-blue-950 flex items-center gap-1.5">
                      <Receipt className="w-4 h-4 text-blue-700" />
                      Đối chiếu biên lai / mã giao dịch nộp phí, lệ phí rời cảng, bến (R11)
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-700">
                      <span>
                        Biên lai đính kèm:{' '}
                        <strong>
                          {primaryFeeDoc ? primaryFeeDoc.fileName : 'Chưa tải ảnh'}
                          {feeReceiptDocs.length > 1 ? ` (+${feeReceiptDocs.length - 1} tệp)` : ''}
                        </strong>{' '}
                        • Mã GD:{' '}
                        <strong className="font-mono text-blue-900">
                          {selectedTrip.feeTransactionCode || 'Chưa nhập'}
                        </strong>
                      </span>
                      {feeReceiptDocs.length > 1 && (
                        <div className="flex flex-wrap items-center gap-1">
                          {feeReceiptDocs.map((doc, idx) => (
                            <button
                              key={doc.id || idx}
                              type="button"
                              onClick={() => openFeeReceiptPreview(doc)}
                              className="px-2 py-0.5 bg-white hover:bg-teal-50 text-teal-900 border border-teal-300 rounded-md text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer transition"
                            >
                              <Eye className="w-3 h-3 text-teal-700" />
                              <span>Biên lai {idx + 1}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <input
                      type="text"
                      value={feeVerifyNote}
                      disabled={isFormReadOnly}
                      readOnly={isFormReadOnly}
                      onChange={(e) => setFeeVerifyNote(e.target.value)}
                      placeholder={isFormReadOnly ? 'Không có ghi chú' : 'Ghi chú đối chiếu biên lai / giao dịch chuyển khoản...'}
                      className="w-full sm:max-w-lg px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white text-slate-900 placeholder:text-slate-400 text-[11px] focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:cursor-default disabled:text-slate-800"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => openFeeReceiptPreview(primaryFeeDoc)}
                      className="px-3 py-1.5 bg-white hover:bg-teal-50 text-teal-900 border border-teal-300 rounded-lg font-bold inline-flex items-center gap-1.5 cursor-pointer transition shadow-2xs"
                    >
                      <Eye className="w-3.5 h-3.5 text-teal-700" />
                      <span>Xem</span>
                    </button>
                    <button
                      type="button"
                      disabled={isFormReadOnly}
                      onClick={() => setFeeVerified(true)}
                      className={`px-3 py-1.5 rounded-lg font-bold transition ${
                        isFormReadOnly ? 'cursor-not-allowed' : 'cursor-pointer'
                      } ${
                        feeVerified
                          ? 'bg-emerald-600 text-white'
                          : isFormReadOnly
                          ? 'bg-slate-200/70 text-slate-400'
                          : 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                      }`}
                    >
                      [X] Đã nộp đủ phí
                    </button>
                    <button
                      type="button"
                      disabled={isFormReadOnly}
                      onClick={() => setFeeVerified(false)}
                      className={`px-3 py-1.5 rounded-lg font-bold transition ${
                        isFormReadOnly ? 'cursor-not-allowed' : 'cursor-pointer'
                      } ${
                        !feeVerified
                          ? 'bg-red-600 text-white'
                          : isFormReadOnly
                          ? 'bg-slate-200/70 text-slate-400'
                          : 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                      }`}
                    >
                      [X] Thiếu / Sai phí
                    </button>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>

        {/* MỤC III: ĐIỀU KIỆN AN TOÀN THỜI TIẾT, VỊ TRÍ NEO ĐẬU CẢNG/CẦU BẾN */}
        <div className="rounded-2xl border border-[#cde0e6] overflow-hidden bg-white shadow-2xs">
          <div className="px-4 py-3 bg-gradient-to-r from-[#eaf4f4] via-[#f2f8f9] to-[#f8fafc] border-b border-[#cfe0e6] border-l-4 border-l-[#0f766e] flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-black text-xs uppercase tracking-wider text-[#0f3d4c] flex items-center gap-2">
              <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-[#0f766e] text-white font-black text-xs shadow-2xs">
                III
              </span>
              <span>Điều kiện an toàn thời tiết, vị trí neo đậu cảng/cầu bến</span>
            </h2>
          </div>

          <div className="p-4 bg-[#f4f8ff] flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <p className="font-bold text-slate-900">
                1. Vị trí neo đậu cảng/cầu bến và các yếu tố khác ảnh hưởng đến an toàn
              </p>
              <p className="text-[11px] text-slate-600">
                Đánh giá sức gió, chiều cao sóng tại cầu bến và độ an toàn luồng lạch
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1.5">
                <span className="font-semibold text-slate-700">Cấp gió:</span>
                <input
                  type="number"
                  value={windForce}
                  disabled={isFormReadOnly}
                  readOnly={isFormReadOnly}
                  onChange={(e) => setWindForce(Number(e.target.value))}
                  className="w-16 p-1.5 font-bold text-center border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:cursor-default disabled:text-slate-800"
                />
              </div>
              <div className="flex items-center gap-1.5">
                <span className="font-semibold text-slate-700">Sóng (m):</span>
                <input
                  type="number"
                  step="0.1"
                  value={waveHeight}
                  disabled={isFormReadOnly}
                  readOnly={isFormReadOnly}
                  onChange={(e) => setWaveHeight(Number(e.target.value))}
                  className="w-16 p-1.5 font-bold text-center border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:cursor-default disabled:text-slate-800"
                />
              </div>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  disabled={isFormReadOnly}
                  onClick={() => setCheckBerthPositionSafe(true)}
                  className={`px-3 py-1.5 rounded-lg font-bold transition ${
                    isFormReadOnly ? 'cursor-not-allowed' : 'cursor-pointer'
                  } ${
                    checkBerthPositionSafe
                      ? 'bg-emerald-600 text-white'
                      : isFormReadOnly
                      ? 'bg-slate-200/70 text-slate-400'
                      : 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                  }`}
                >
                  [X] Đủ ĐK rời cảng/bến
                </button>
                <button
                  type="button"
                  disabled={isFormReadOnly}
                  onClick={() => setCheckBerthPositionSafe(false)}
                  className={`px-3 py-1.5 rounded-lg font-bold transition ${
                    isFormReadOnly ? 'cursor-not-allowed' : 'cursor-pointer'
                  } ${
                    !checkBerthPositionSafe
                      ? 'bg-red-600 text-white'
                      : isFormReadOnly
                      ? 'bg-slate-200/70 text-slate-400'
                      : 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                  }`}
                >
                  [X] Không đủ ĐK
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* MỤC IV: THỦ TỤC TÀU XUẤT CẢNG/BẾN */}
        <div className="rounded-2xl border border-[#cde0e6] overflow-hidden bg-white shadow-2xs">
          <div className="px-4 py-3 bg-gradient-to-r from-[#eaf4f4] via-[#f2f8f9] to-[#f8fafc] border-b border-[#cfe0e6] border-l-4 border-l-[#0f766e] flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-black text-xs uppercase tracking-wider text-[#0f3d4c] flex items-center gap-2">
              <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-[#0f766e] text-white font-black text-xs shadow-2xs">
                IV
              </span>
              <span>Thủ tục tàu xuất cảng/bến</span>
            </h2>
          </div>

          <div className="p-4 bg-[#f4f8ff] grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div>
              <label className="block font-bold text-slate-700 mb-1">1. Hàng xuất cảng/bến (tấn)</label>
              <input
                type="number"
                step="0.1"
                value={actualCargoTons}
                disabled={isFormReadOnly}
                readOnly={isFormReadOnly}
                onChange={(e) => setActualCargoTons(Number(e.target.value))}
                className="w-full p-2 font-bold border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:cursor-default disabled:text-slate-800"
              />
            </div>

            <div>
              <label className="block font-bold text-slate-700 mb-1">
                2. Hành khách xuất cảng/bến (người)
              </label>
              <input
                type="number"
                value={actualPaxCount}
                disabled={isFormReadOnly}
                readOnly={isFormReadOnly}
                onChange={(e) => setActualPaxCount(Number(e.target.value))}
                className="w-full p-2 font-bold border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:cursor-default disabled:text-slate-800"
              />
            </div>

            <div>
              <label className="block font-bold text-slate-700 mb-1">Áo phao thực tế kiểm đếm</label>
              <input
                type="number"
                value={actualLifeJackets}
                disabled={isFormReadOnly}
                readOnly={isFormReadOnly}
                onChange={(e) => setActualLifeJackets(Number(e.target.value))}
                className="w-full p-2 font-bold border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:cursor-default disabled:text-slate-800"
              />
            </div>

            <div>
              <label className="block font-bold text-slate-700 mb-1">
                3. Thay đổi định biên, giấy tờ khi vào cảng, bến
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={isFormReadOnly}
                  onClick={() => setCrewOrDocChanged(false)}
                  className={`flex-1 py-2 rounded-lg font-bold transition ${
                    isFormReadOnly ? 'cursor-not-allowed' : 'cursor-pointer'
                  } ${
                    !crewOrDocChanged
                      ? 'bg-emerald-600 text-white'
                      : isFormReadOnly
                      ? 'bg-slate-200/70 text-slate-400'
                      : 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                  }`}
                >
                  Không
                </button>
                <button
                  type="button"
                  disabled={isFormReadOnly}
                  onClick={() => setCrewOrDocChanged(true)}
                  className={`flex-1 py-2 rounded-lg font-bold transition ${
                    isFormReadOnly ? 'cursor-not-allowed' : 'cursor-pointer'
                  } ${
                    crewOrDocChanged
                      ? 'bg-amber-600 text-white'
                      : isFormReadOnly
                      ? 'bg-slate-200/70 text-slate-400'
                      : 'bg-slate-200 text-slate-600 hover:bg-slate-300'
                  }`}
                >
                  Có
                </button>
              </div>
              {crewOrDocChanged && (
                <input
                  type="text"
                  value={crewOrDocChangedDetails}
                  disabled={isFormReadOnly}
                  readOnly={isFormReadOnly}
                  onChange={(e) => setCrewOrDocChangedDetails(e.target.value)}
                  placeholder={isFormReadOnly ? 'Không có ghi chú' : 'Ghi rõ nội dung thay đổi...'}
                  className="w-full mt-2 px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white text-slate-900 placeholder:text-slate-400 text-[11px] focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:cursor-default disabled:text-slate-800"
                />
              )}
            </div>
          </div>
        </div>

        {/* ẢNH CHỤP HIỆN TRƯỜNG & GHI CHÚ KIỂM TRA */}
        <div
          onDragOver={(e) => {
            if (!isFormReadOnly) e.preventDefault();
          }}
          onDrop={(e) => {
            e.preventDefault();
            if (isFormReadOnly) return;
            handlePhotoFilesSelected(e.dataTransfer.files);
          }}
          className="rounded-2xl border border-[#cde0e6] overflow-hidden bg-white shadow-2xs"
        >
          {!isFormReadOnly && (
            <>
              <input
                ref={photoInputRef}
                type="file"
                accept="image/*"
                multiple
                onChange={(e) => handlePhotoFilesSelected(e.target.files)}
                className="hidden"
              />
              <input
                ref={cameraPhotoInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                onChange={(e) => handlePhotoFilesSelected(e.target.files)}
                className="hidden"
              />
            </>
          )}

          <div className="px-4 py-3 bg-gradient-to-r from-[#eaf4f4] via-[#f2f8f9] to-[#f8fafc] border-b border-[#cfe0e6] border-l-4 border-l-[#0f766e] flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-black text-xs uppercase tracking-wider text-[#0f3d4c] flex items-center gap-2">
              <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-[#0f766e] text-white shadow-2xs shrink-0">
                <Camera className="w-3.5 h-3.5" />
              </span>
              <span>Ảnh chụp hiện trường tại cầu bến &amp; Ghi chú kiểm tra</span>
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-slate-600 font-semibold">
                {photos.length} ảnh đã ghi nhận
              </span>
              {!isFormReadOnly && (
                <>
                  <button
                    type="button"
                    onClick={() => cameraPhotoInputRef.current?.click()}
                    className="px-3 py-1.5 bg-[#0f766e] hover:bg-[#0d5f59] text-white rounded-lg text-[11px] font-bold flex items-center gap-1.5 shadow-2xs transition cursor-pointer"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>Chụp ảnh hiện trường</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => photoInputRef.current?.click()}
                    className="px-3 py-1.5 bg-white hover:bg-teal-50 text-[#0f3d4c] border border-[#b5d4dc] rounded-lg text-[11px] font-bold flex items-center gap-1.5 shadow-2xs transition cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5 text-[#0f766e]" />
                    <span>Tải ảnh lên</span>
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="p-4 bg-[#f4f8ff] space-y-4">
            {photoUploadNotice && (
              <div className="px-3 py-2 bg-blue-50 border border-blue-200 rounded-lg text-[11px] font-semibold text-blue-800 flex items-center justify-between gap-2">
                <span>{photoUploadNotice}</span>
                <button
                  type="button"
                  onClick={() => setPhotoUploadNotice(null)}
                  className="text-blue-600 hover:text-blue-900 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {photos.length > 0 && (
              <div className="flex flex-wrap gap-2.5">
                {photos.map((url, i) => (
                  <div
                    key={i}
                    onClick={() => setPreviewPhotoUrl(url)}
                    className="group relative w-28 h-20 sm:w-32 sm:h-24 rounded-xl overflow-hidden border border-slate-300 bg-white shadow-2xs cursor-pointer shrink-0"
                  >
                    <img
                      src={url}
                      alt={`Hiện trường ${i + 1}`}
                      className="w-full h-full object-cover transition duration-200 group-hover:scale-105"
                    />
                    <div className="absolute inset-0 bg-slate-900/0 group-hover:bg-slate-900/25 transition flex items-center justify-center">
                      <ZoomIn className="w-4 h-4 text-white opacity-0 group-hover:opacity-100 transition drop-shadow" />
                    </div>
                    {!isFormReadOnly && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemovePhoto(i);
                        }}
                        title="Xóa ảnh này"
                        className="absolute top-1 right-1 p-1 rounded-md bg-red-600/90 hover:bg-red-700 text-white shadow-xs transition cursor-pointer sm:opacity-0 sm:group-hover:opacity-100"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                    <span className="absolute bottom-1 left-1 bg-slate-900/75 text-white text-[9px] px-1.5 py-0.5 rounded font-mono">
                      #{i + 1}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {/* GHI CHÚ KIỂM TRA */}
            <div className={photos.length > 0 ? 'pt-3 border-t border-[#d3e2f7]' : ''}>
              <label className="block font-bold text-slate-800 mb-1.5">
                Ghi chú tổng hợp của nhân viên kiểm tra:
              </label>
              <textarea
                value={notes}
                disabled={isFormReadOnly}
                readOnly={isFormReadOnly}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                className="w-full p-2.5 border border-slate-300 rounded-xl bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:cursor-default disabled:text-slate-800"
                placeholder={isFormReadOnly ? 'Không có ghi chú' : 'Ghi nhận hiện trường...'}
              />
            </div>
          </div>
        </div>

        {/* NẾU CÓ MỤC KHÔNG ĐẠT */}
        {hasAnyFailure && (
          <div className="p-4 bg-red-50 border border-red-200 rounded-xl space-y-3">
            <div className="flex items-center gap-2 text-red-900 font-bold">
              <AlertTriangle className="w-4 h-4 text-red-600" />
              <span>Phát hiện tiêu chí không đạt - Chọn nhóm lý do để trả lại Chủ tàu/Thuyền trưởng:</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Nhóm lý do từ chối:</label>
                <select
                  value={rejectReasonCategory}
                  disabled={isFormReadOnly}
                  onChange={(e) => setRejectReasonCategory(e.target.value)}
                  className="w-full p-2 border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:cursor-default disabled:text-slate-800"
                >
                  <option value="SỐ_NGƯỜI_VƯỢT_QUY_ĐỊNH">Số người thực tế vượt quá sức chở</option>
                  <option value="THIẾU_ÁO_PHAO">Thiếu trang thiết bị cứu sinh / Áo phao</option>
                  <option value="GIẤY_TỜ_HẾT_HẠN">Giấy tờ phương tiện / Chứng chỉ thuyền viên chưa đạt</option>
                  <option value="THỜI_TIẾT_VƯỢT_CẤP">Điều kiện thời tiết / Vị trí neo đậu không an toàn</option>
                  <option value="HÀNG_HÓA_QUÁ_TẢI">Hàng hóa độc hại hoặc vượt trọng tải</option>
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Chi tiết yêu cầu khắc phục:</label>
                <input
                  type="text"
                  value={rejectDetails}
                  disabled={isFormReadOnly}
                  readOnly={isFormReadOnly}
                  onChange={(e) => setRejectDetails(e.target.value)}
                  placeholder={isFormReadOnly ? 'Không có ghi chú' : 'Ghi rõ nội dung cần khắc phục trước khi rời cảng/bến...'}
                  className="w-full p-2 border border-slate-300 rounded-lg bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 disabled:cursor-default disabled:text-slate-800"
                />
              </div>
            </div>
          </div>
        )}

        {/* ĐỀ XUẤT XỬ LÝ & CÁC NÚT KẾT LUẬN */}
        <div className="p-4 bg-teal-50/70 border border-teal-200 rounded-xl flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-black text-teal-950 uppercase">ĐỀ XUẤT XỬ LÝ¹:</p>
            <p className="text-xs font-bold text-teal-900 mt-0.5">
              {hasAnyFailure
                ? 'Không đủ điều kiện an toàn cấp phép cho tàu rời cảng'
                : 'Đủ điều kiện an toàn cấp phép cho tàu rời cảng'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowPreviewModal(true)}
            className="px-3.5 py-2 bg-white hover:bg-teal-100 text-teal-900 border border-teal-300 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Eye className="w-4 h-4" />
            <span>Xem biên bản kiểm tra</span>
          </button>
        </div>

        <footer className="-mx-5 sm:-mx-6 -mb-5 sm:-mb-6 px-5 sm:px-6 py-4 bg-gradient-to-r from-[#0f293a] via-[#13364a] to-[#0f3d4c] border-t border-[#1e4b60] rounded-b-[20px] sm:rounded-b-[24px] flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={handleBackToList}
            className="px-4 py-2.5 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 rounded-xl font-bold flex items-center gap-1.5 transition cursor-pointer shadow-2xs"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Quay lại danh sách hồ sơ cần xử lý</span>
          </button>

          {isFormReadOnly ? (
            <div className="px-3.5 py-2 rounded-xl bg-white/10 border border-white/20 text-slate-100 font-bold flex items-center gap-2">
              <Lock className="w-4 h-4 text-amber-300 shrink-0" />
              <span>
                {isSubmittedToDept
                  ? `Chế độ chỉ xem — Hồ sơ đã gửi lên Sở (${getStatusInfo(selectedTrip.status).label})`
                  : `Chế độ chỉ xem (${getStatusInfo(selectedTrip.status).label})`}
              </span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={isSubmittingReturn}
                onClick={openReturnCaptainModal}
                className="px-4 py-2.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white rounded-xl font-bold flex items-center gap-1.5 transition cursor-pointer shadow-xs"
              >
                <RotateCcw className="w-4 h-4" />
                <span>Trả lại cho chủ tàu</span>
              </button>

              {canonicalStatus === 'TRA_BQL_CANG' ? (
                <button
                  type="button"
                  disabled={isSubmittingReturn}
                  onClick={handleResubmitToDept}
                  className="px-5 py-2.5 bg-[#0d62e8] hover:bg-[#0951c4] disabled:opacity-50 text-white rounded-xl font-black flex items-center gap-2 transition cursor-pointer shadow-sm"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Gửi lại Sở Xây dựng →</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={isSubmittingReturn}
                  onClick={() => void handleConclusion('ELIGIBLE')}
                  className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-xl font-black flex items-center gap-2 transition cursor-pointer shadow-sm"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Xác nhận đạt &amp; Gửi lên Sở Xây dựng →</span>
                </button>
              )}
            </div>
          )}
        </footer>
      </div>

      {/* Modal Trả lại hồ sơ về tài khoản Chủ tàu */}
      {showReturnCaptainModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs">
          <div className="bg-white rounded-2xl p-6 max-w-md w-full shadow-2xl border border-amber-200 space-y-4 text-xs">
            <div className="flex items-start justify-between gap-2">
              <h3 className="font-black text-base text-slate-900">
                Xác nhận trả hồ sơ {selectedTrip.tripNumber} cho Chủ tàu
              </h3>
              <button
                type="button"
                onClick={() => {
                  setShowReturnCaptainModal(false);
                  setReturnModalError(null);
                }}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                aria-label="Đóng"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-slate-600 leading-relaxed">
              Hồ sơ tàu <strong>{selectedTrip.vesselName} ({selectedTrip.vesselRegNumber})</strong> sẽ được chuyển trực tiếp về tài khoản Chủ tàu (<strong>{selectedTrip.captainName}</strong>) để chỉnh sửa và nộp lại.
            </p>
            <div>
              <label className="block font-bold text-slate-800 mb-1">
                Lý do trả hồ sơ (*):
              </label>
              <textarea
                rows={3}
                value={returnReasonText}
                onChange={(e) => {
                  setReturnReasonText(e.target.value);
                  if (returnModalError) setReturnModalError(null);
                }}
                placeholder="Nhập rõ lý do trả hồ sơ và nội dung cần Chủ tàu bổ sung (tối thiểu 5 ký tự)..."
                className="w-full p-2.5 border border-slate-300 rounded-xl bg-white text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500"
              />
              {returnModalError && (
                <p className="mt-1.5 text-[11px] font-semibold text-red-600">
                  {returnModalError}
                </p>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setShowReturnCaptainModal(false);
                  setReturnModalError(null);
                }}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="button"
                onClick={handleReturnToCaptain}
                className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-xl font-black flex items-center gap-1.5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Xác nhận trả hồ sơ</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal đọc và xem chi tiết Hồ sơ giấy tờ, tài liệu của tàu (Mục I) */}
      {certDetailTab && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto">
          <div className="bg-white rounded-[24px] border border-[#dce8f7] shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden">
            {/* Header Modal */}
            <div className="px-5 py-4 bg-gradient-to-r from-[#065fd4] via-[#0c74e8] to-[#1a8df5] text-white flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[11px] font-bold text-[#fde68a] uppercase">
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  <span>Đọc &amp; Đối chiếu Hồ sơ phương tiện tại bến</span>
                </div>
                <h3 className="text-sm sm:text-base font-black truncate mt-0.5">
                  Tàu {selectedTrip.vesselName} ({selectedTrip.vesselRegNumber}) • Hồ sơ {selectedTrip.tripNumber}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setCertDetailTab(null)}
                className="p-2 rounded-full bg-white/15 hover:bg-white/25 text-white transition cursor-pointer shrink-0"
                title="Đóng cửa sổ"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Tab chuyển đổi nhanh giữa 3 GCN + Tài liệu đính kèm */}
            <div className="px-5 pt-3 pb-2 bg-slate-50 border-b border-slate-200 flex flex-wrap gap-2 shrink-0">
              {[
                { id: 'REGISTRATION' as CertDetailTab, label: '1. GCN đăng ký PTTNĐ' },
                { id: 'TECH_SAFETY' as CertDetailTab, label: '2. GCN ATKT & BVMT PTTNĐ' },
                { id: 'INSURANCE' as CertDetailTab, label: '3. GCN Bảo hiểm TN dân sự' },
                {
                  id: 'ALL_DOCS' as CertDetailTab,
                  label: `Tài liệu chuyến & Thuyền viên (${(selectedTrip.uploadedDocuments?.length || 0) + selectedTrip.crewMembers.length})`,
                },
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setCertDetailTab(tab.id)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer border ${
                    certDetailTab === tab.id
                      ? 'bg-teal-700 text-white border-teal-700 shadow-xs'
                      : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Nội dung chi tiết */}
            <div className="p-5 overflow-y-auto space-y-5 text-xs flex-1">
              {certDetailTab !== 'ALL_DOCS' ? (
                (() => {
                  const uploadedDocs = selectedTrip.uploadedDocuments || [];
                  const isReg = certDetailTab === 'REGISTRATION';
                  const isTech = certDetailTab === 'TECH_SAFETY';

                  const activeConfig = isReg
                    ? {
                        fullName: 'Giấy chứng nhận đăng ký phương tiện thủy nội địa (PTTNĐ)',
                        certNo:
                          selectedVessel?.registryCertNo ||
                          `ĐK-${selectedTrip.vesselRegNumber.replace('-', '/')}`,
                        issuer: 'Sở Xây dựng tỉnh Quảng Ngãi (Phòng QLVT & ATGT)',
                        issueDate: certRegIssueDate,
                        expireDate: certRegExpireDate,
                        note: certRegNote,
                        uploadedDoc: uploadedDocs.find((d) => d.category === 'REGISTRATION_CERT'),
                        scopeSummary:
                          'Chứng nhận quyền sở hữu hợp pháp, số đăng ký hành chính, cảng đăng ký và các thông số kỹ thuật cơ bản của phương tiện thủy nội địa mang cấp VR-SB.',
                      }
                    : isTech
                    ? {
                        fullName:
                          'Giấy chứng nhận an toàn kỹ thuật và bảo vệ môi trường phương tiện thủy nội địa (VR-SB)',
                        certNo: `ATKT-${selectedTrip.vesselRegNumber}/${(certTechIssueDate || '2025').slice(0, 4)}`,
                        issuer: 'Chi cục Đăng kiểm số 4 - Cục Đăng kiểm Việt Nam',
                        issueDate: certTechIssueDate,
                        expireDate: certTechExpireDate,
                        note: certTechNote,
                        uploadedDoc: uploadedDocs.find((d) => d.category === 'TECH_SAFETY_CERT'),
                        scopeSummary:
                          'Xác nhận kết cấu thân vỏ, máy chính, hệ thống lái, trang thiết bị cứu sinh (áo phao, phao tròn), trang thiết bị phòng chống cháy nổ và ngăn ngừa ô nhiễm môi trường đáp ứng QCVN 72:2013/BGTVT.',
                      }
                    : {
                        fullName:
                          'Giấy chứng nhận bảo hiểm bắt buộc trách nhiệm dân sự của chủ tàu đối với hành khách & bên thứ ba',
                        certNo: `BH-TNDS-${(certInsIssueDate || '2026').slice(0, 4)}/${selectedTrip.vesselRegNumber.replace('QNg-', '')}`,
                        issuer: 'Tổng Công ty Bảo hiểm Bảo Việt - Chi nhánh Quảng Ngãi',
                        issueDate: certInsIssueDate,
                        expireDate: certInsExpireDate,
                        note: certInsNote,
                        uploadedDoc: uploadedDocs.find((d) => d.category === 'CIVIL_INSURANCE'),
                        scopeSummary: `Bảo hiểm trách nhiệm dân sự bắt buộc cho tối đa ${selectedVessel?.maxPassengers ?? 35} hành khách, ${selectedVessel?.minCrew ?? 3} thuyền viên và thiệt hại tài sản bên thứ ba theo quy định hiện hành.`,
                      };

                  return (
                    <>
                      {/* A. Thông tin pháp lý giấy chứng nhận */}
                      <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-3">
                        <div className="flex flex-wrap items-start justify-between gap-2 pb-2.5 border-b border-slate-200">
                          <div>
                            <p className="text-[11px] font-bold uppercase text-teal-800">
                              Thông tin văn bản pháp lý
                            </p>
                            <h4 className="text-sm font-black text-slate-900 mt-0.5">
                              {activeConfig.fullName}
                            </h4>
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                          <div className="p-2.5 bg-white rounded-lg border border-slate-200">
                            <span className="text-[10px] font-bold uppercase text-slate-500 block">
                              Số giấy chứng nhận
                            </span>
                            <span className="font-mono font-black text-slate-900 text-xs mt-0.5 block">
                              {activeConfig.certNo}
                            </span>
                          </div>
                          <div className="p-2.5 bg-white rounded-lg border border-slate-200 sm:col-span-2">
                            <span className="text-[10px] font-bold uppercase text-slate-500 block">
                              Cơ quan cấp / Đơn vị phát hành
                            </span>
                            <span className="font-bold text-slate-900 text-xs mt-0.5 block">
                              {activeConfig.issuer}
                            </span>
                          </div>
                          <div className="p-2.5 bg-white rounded-lg border border-slate-200">
                            <span className="text-[10px] font-bold uppercase text-slate-500 flex items-center gap-1">
                              <Calendar className="w-3 h-3 text-blue-600" />
                              Ngày cấp
                            </span>
                            <span className="font-bold text-slate-900 text-xs mt-0.5 block">
                              {formatViDate(activeConfig.issueDate)}
                            </span>
                          </div>
                          <div className="p-2.5 bg-white rounded-lg border border-slate-200">
                            <span className="text-[10px] font-bold uppercase text-slate-500 flex items-center gap-1">
                              <Calendar className="w-3 h-3 text-amber-600" />
                              Ngày hết hạn
                            </span>
                            <span className="font-bold text-slate-900 text-xs mt-0.5 block">
                              {activeConfig.expireDate
                                ? formatViDate(activeConfig.expireDate)
                                : 'Không thời hạn'}
                            </span>
                          </div>
                          <div className="p-2.5 bg-white rounded-lg border border-slate-200">
                            <span className="text-[10px] font-bold uppercase text-slate-500 block">
                              Cảng / Khu vực đăng ký
                            </span>
                            <span className="font-bold text-slate-900 text-xs mt-0.5 block">
                              {selectedVessel?.registryPort || 'Quảng Ngãi'}
                            </span>
                          </div>
                        </div>

                        <p className="text-[11px] text-slate-700 leading-relaxed bg-white p-3 rounded-lg border border-slate-200">
                          <strong className="text-slate-900">Phạm vi &amp; Nội dung chứng nhận: </strong>
                          {activeConfig.scopeSummary}
                        </p>
                      </div>

                      {/* B. Thông số phương tiện đối chiếu thực tế */}
                      <div className="p-4 rounded-xl border border-slate-200 bg-white space-y-3">
                        <h5 className="font-black text-slate-800 uppercase text-[11px] flex items-center gap-1.5">
                          <Ship className="w-4 h-4 text-blue-600" />
                          Thông số phương tiện &amp; Chủ sở hữu dùng để đối chiếu tại bến
                        </h5>

                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-[11px]">
                          <div>
                            <span className="text-slate-500 block">Tên phương tiện:</span>
                            <strong className="text-slate-900">{selectedTrip.vesselName}</strong>
                          </div>
                          <div>
                            <span className="text-slate-500 block">Số đăng ký:</span>
                            <strong className="text-slate-900 font-mono">{selectedTrip.vesselRegNumber}</strong>
                          </div>
                          <div>
                            <span className="text-slate-500 block">Loại phương tiện:</span>
                            <strong className="text-slate-900">
                              {selectedVessel?.vesselType || 'Tàu khách cao tốc VR-SB'}
                            </strong>
                          </div>
                          <div>
                            <span className="text-slate-500 block">Chủ tàu / Doanh nghiệp:</span>
                            <strong className="text-slate-900">
                              {selectedVessel?.ownerName || selectedTrip.captainName}
                            </strong>
                          </div>
                          <div>
                            <span className="text-slate-500 block">Điện thoại chủ tàu:</span>
                            <strong className="text-slate-900">
                              {selectedVessel?.ownerPhone || '---'}
                            </strong>
                          </div>
                          <div>
                            <span className="text-slate-500 block">Công suất máy / DWT:</span>
                            <strong className="text-slate-900">
                              {enginePowerCv} CV • {deadweightTons} tấn DWT
                            </strong>
                          </div>
                          <div>
                            <span className="text-slate-500 block">Sức chở tối đa cho phép:</span>
                            <strong className="text-slate-900">
                              {selectedVessel?.maxPassengers ?? '--'} hành khách • {selectedVessel?.maxCargoTons ?? '--'} tấn hàng
                            </strong>
                          </div>
                          <div>
                            <span className="text-slate-500 block">Giới hạn sóng / gió tối đa:</span>
                            <strong className="text-slate-900">
                              Gió cấp {selectedVessel?.maxWindForce ?? '--'} • Sóng {selectedVessel?.maxWaveHeight ?? '--'} m
                            </strong>
                          </div>
                          <div>
                            <span className="text-slate-500 block">Định biên tối thiểu:</span>
                            <strong className="text-slate-900">
                              {selectedVessel?.minCrew ?? 3} thuyền viên (Chuyến khai: {selectedTrip.crewMembers.length})
                            </strong>
                          </div>
                        </div>
                      </div>

                      {/* C. Tài liệu đính kèm / Bản điện tử */}
                      <div className="p-4 rounded-xl border border-blue-200 bg-blue-50/50 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h5 className="font-black text-blue-950 uppercase text-[11px] flex items-center gap-1.5">
                            <FileCheck2 className="w-4 h-4 text-blue-700" />
                            Bản đính kèm &amp; Tài liệu điện tử từ Chủ tàu / CSDL VR-SB
                          </h5>
                          <span className="px-2 py-0.5 rounded bg-white border border-blue-200 text-[10px] font-bold text-blue-800">
                            {activeConfig.uploadedDoc
                              ? 'Tệp Chủ tàu tải lên kèm chuyến'
                              : 'Bản trích xuất điện tử từ Hồ sơ phương tiện'}
                          </span>
                        </div>

                        {activeConfig.uploadedDoc ? (
                          <div className="p-3 bg-white rounded-xl border border-blue-200 space-y-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <p className="font-bold text-slate-900 text-xs">
                                  {activeConfig.uploadedDoc.fileName}
                                </p>
                                <p className="text-[11px] text-slate-500">
                                  Định dạng: {activeConfig.uploadedDoc.fileType} • Dung lượng:{' '}
                                  {activeConfig.uploadedDoc.fileSize} • Tải lên lúc:{' '}
                                  {formatDateTime(activeConfig.uploadedDoc.uploadedAt)}
                                </p>
                              </div>
                              {activeConfig.uploadedDoc.validUntil && (
                                <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 text-[10px] font-bold">
                                  Hạn ghi nhận: {formatViDate(activeConfig.uploadedDoc.validUntil)}
                                </span>
                              )}
                            </div>
                            {activeConfig.uploadedDoc.note && (
                              <p className="text-[11px] text-slate-700 bg-slate-50 p-2 rounded-lg border border-slate-200">
                                Ghi chú của Chủ tàu: {activeConfig.uploadedDoc.note}
                              </p>
                            )}
                            {activeConfig.uploadedDoc.previewUrl &&
                            (activeConfig.uploadedDoc.previewUrl.startsWith('data:image') ||
                              activeConfig.uploadedDoc.previewUrl.startsWith('http')) ? (
                              <div className="rounded-lg overflow-hidden border border-slate-200 bg-slate-100 max-h-72 flex items-center justify-center">
                                <img
                                  src={activeConfig.uploadedDoc.previewUrl}
                                  alt={activeConfig.uploadedDoc.fileName}
                                  className="max-h-72 object-contain"
                                />
                              </div>
                            ) : (
                              <div className="p-3 rounded-lg bg-slate-50 border border-dashed border-slate-300 text-[11px] text-slate-600 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  <FileText className="w-4 h-4 text-blue-600 shrink-0" />
                                  <span>
                                    Tài liệu điện tử {activeConfig.uploadedDoc.fileType} đã được kiểm tra định dạng hợp lệ và đối chiếu với hồ sơ phương tiện <strong>{selectedTrip.vesselRegNumber}</strong>.
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setPreviewDocModal({
                                      title: activeConfig.uploadedDoc!.categoryName,
                                      badgeText: activeConfig.uploadedDoc!.fileType,
                                      fileName: activeConfig.uploadedDoc!.fileName,
                                      fileType: activeConfig.uploadedDoc!.fileType,
                                      fileSize: activeConfig.uploadedDoc!.fileSize,
                                      uploadedAt: activeConfig.uploadedDoc!.uploadedAt,
                                      note: activeConfig.uploadedDoc!.note,
                                      previewUrl: activeConfig.uploadedDoc!.previewUrl,
                                      storageKey: activeConfig.uploadedDoc!.storageKey,
                                      serverUrl: activeConfig.uploadedDoc!.serverUrl,
                                      tripNumber: selectedTrip.tripNumber,
                                      docId: activeConfig.uploadedDoc!.id,
                                      docCategory: activeConfig.uploadedDoc!.category,
                                    })
                                  }
                                  className="px-2.5 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-bold text-[11px] flex items-center gap-1 cursor-pointer"
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                  <span>Mở xem tệp</span>
                                </button>
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="p-3.5 bg-white rounded-xl border border-blue-200 text-[11px] text-slate-700 space-y-1.5">
                            <p className="font-bold text-slate-900 flex items-center gap-1.5">
                              <BadgeCheck className="w-4 h-4 text-emerald-600 shrink-0" />
                              Đã đồng bộ từ Cơ sở dữ liệu Phương tiện VR-SB tỉnh Quảng Ngãi (Mã PT: {selectedVessel?.id || selectedTrip.vesselId})
                            </p>
                            <p>
                              Chủ tàu đã lưu trữ bản gốc điện tử trong danh mục phương tiện dài hạn. Ban Quản lý Cảng có thể đối chiếu trực tiếp với bản chính trên tàu khi kiểm tra tại cầu cảng.
                            </p>
                          </div>
                        )}
                      </div>

                      {/* Thông tin ghi chú của giấy chứng nhận (chỉ xem) */}
                      {activeConfig.note && (
                        <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50 text-[11px] text-slate-700">
                          <strong className="text-slate-900">Ghi chú kèm giấy chứng nhận: </strong>
                          {activeConfig.note}
                        </div>
                      )}
                    </>
                  );
                })()
              ) : (
                <div className="space-y-5">
                  {/* Danh sách tài liệu đính kèm chuyến */}
                  <div className="space-y-2.5">
                    <h4 className="font-black text-slate-800 uppercase text-[11px] flex items-center gap-1.5">
                      <Paperclip className="w-4 h-4 text-blue-600" />
                      1. Tệp hồ sơ Chủ tàu / Thuyền trưởng đính kèm chuyến ({selectedTrip.uploadedDocuments?.length || 0} tệp)
                    </h4>

                    {selectedTrip.uploadedDocuments && selectedTrip.uploadedDocuments.length > 0 ? (
                      <div className="divide-y divide-[#d3e2f7] border border-[#c8dcf7] rounded-xl overflow-hidden bg-white">
                        {selectedTrip.uploadedDocuments.map((doc, docIdx) => (
                          <div
                            key={doc.id}
                            className={`p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 transition-colors ${
                              docIdx % 2 === 0 ? 'bg-white hover:bg-blue-50/70' : 'bg-[#eaf2fc] hover:bg-[#dceafb]'
                            }`}
                          >
                            <div className="space-y-0.5">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="px-2 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200 text-[10px] font-bold">
                                  {doc.categoryName}
                                </span>
                                <span className="font-bold text-slate-900">{doc.fileName}</span>
                              </div>
                              <p className="text-[11px] text-slate-500">
                                {doc.fileType} • {doc.fileSize} • Tải lên: {formatDateTime(doc.uploadedAt)}
                                {doc.validUntil ? ` • Hạn: ${formatViDate(doc.validUntil)}` : ''}
                              </p>
                              {doc.note && <p className="text-[11px] text-slate-600">Ghi chú: {doc.note}</p>}
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-800 border border-emerald-200 text-[10px] font-bold">
                                ✓ Đã đính kèm
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  setPreviewDocModal({
                                    title: doc.categoryName,
                                    badgeText: doc.fileType,
                                    fileName: doc.fileName,
                                    fileType: doc.fileType,
                                    fileSize: doc.fileSize,
                                    uploadedAt: doc.uploadedAt,
                                    note: doc.note,
                                    previewUrl: doc.previewUrl,
                                    storageKey: doc.storageKey,
                                    serverUrl: doc.serverUrl,
                                    tripNumber: selectedTrip.tripNumber,
                                    docId: doc.id,
                                    docCategory: doc.category,
                                  })
                                }
                                className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                              >
                                <Eye className="w-3 h-3" />
                                <span>Xem tệp</span>
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-slate-600 text-[11px]">
                        Chuyến này sử dụng hồ sơ gốc dài hạn đã xác thực trong Cơ sở dữ liệu phương tiện VR-SB ({selectedTrip.vesselRegNumber}). Chuyển sang các tab GCN 1, 2, 3 ở trên để đọc thông tin chi tiết từng giấy chứng nhận.
                      </div>
                    )}
                  </div>

                  {/* Danh sách bằng cấp chứng chỉ thuyền viên đi cùng */}
                  <div className="space-y-2.5">
                    <h4 className="font-black text-slate-800 uppercase text-[11px] flex items-center gap-1.5">
                      <UserCheck className="w-4 h-4 text-teal-600" />
                      2. Danh bạ chứng chỉ chuyên môn thuyền viên trên chuyến ({selectedTrip.crewMembers.length} người)
                    </h4>
                    <div className="overflow-x-auto border border-[#c8dcf7] rounded-xl">
                      <table className="w-full text-left border-collapse">
                        <thead className="bg-[#d9e8fc] text-[#07244d] text-[10px] font-bold uppercase border-b border-[#bdd5f6]">
                          <tr>
                            <th className="py-2.5 px-3">Họ và tên</th>
                            <th className="py-2.5 px-3">Chức danh</th>
                            <th className="py-2.5 px-3">Số bằng / CCCM</th>
                            <th className="py-2.5 px-3">Hạng chứng chỉ</th>
                            <th className="py-2.5 px-3">Hạn sử dụng</th>
                            <th className="py-2.5 px-3 text-right">Tệp PDF / Ảnh</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#d3e2f7] text-[11px]">
                          {selectedTrip.crewMembers.map((crew, idx) => {
                            const fullCrew = repository.getCrewById(crew.crewId);
                            const tripCrewDoc = selectedTrip.uploadedDocuments?.find(
                              (d) => d.category === 'CREW_CERTIFICATE' && (d.crewId === crew.crewId || (idx === 0 && !d.crewId))
                            );
                            const certAttachment = fullCrew?.certDocument || tripCrewDoc;
                            const hasUploadedFile = Boolean(certAttachment?.storageKey || certAttachment?.previewUrl || certAttachment?.serverUrl);

                            return (
                              <tr
                                key={crew.crewId || idx}
                                className={`transition-colors ${
                                  idx % 2 === 0 ? 'bg-white hover:bg-blue-50/70' : 'bg-[#eaf2fc] hover:bg-[#dceafb]'
                                }`}
                              >
                                <td className="py-2 px-3 font-bold text-slate-900">{crew.fullName}</td>
                                <td className="py-2 px-3 text-slate-700">{crew.positionTitle}</td>
                                <td className="py-2 px-3 font-mono font-semibold text-slate-800">{crew.certNumber}</td>
                                <td className="py-2 px-3 text-slate-700">
                                  {fullCrew?.certType || `Chứng chỉ ${crew.positionTitle}`}
                                </td>
                                <td className="py-2 px-3 font-semibold text-slate-900 whitespace-nowrap">
                                  {crew.certExpireDate ? formatViDate(crew.certExpireDate) : 'Không thời hạn'}
                                </td>
                                <td className="py-2 px-3 text-right">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPreviewDocModal({
                                        title: `Chứng chỉ chuyên môn: ${crew.fullName}`,
                                        badgeText: crew.positionTitle,
                                        fileName: certAttachment?.fileName,
                                        fileType: certAttachment?.fileType,
                                        fileSize: certAttachment?.fileSize,
                                        uploadedAt: certAttachment?.uploadedAt,
                                        uploadedByName: fullCrew?.certDocument?.uploadedByName,
                                        note: certAttachment?.note,
                                        previewUrl: certAttachment?.previewUrl,
                                        storageKey: certAttachment?.storageKey,
                                        serverUrl: certAttachment?.serverUrl,
                                        tripNumber: selectedTrip.tripNumber,
                                        docId: tripCrewDoc?.id,
                                        docCategory: 'CREW_CERTIFICATE',
                                        metadata: [
                                          { label: 'Thuyền viên', value: crew.fullName },
                                          { label: 'Số bằng', value: crew.certNumber },
                                          { label: 'Hạng bằng', value: fullCrew?.certType || crew.positionTitle },
                                          { label: 'Hạn sử dụng', value: formatViDate(crew.certExpireDate) },
                                        ],
                                      })
                                    }
                                    className={`px-2.5 py-1 rounded-lg text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer ${
                                      hasUploadedFile
                                        ? 'bg-blue-600 hover:bg-blue-700 text-white'
                                        : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                                    }`}
                                  >
                                    <Eye className="w-3 h-3" />
                                    <span>{hasUploadedFile ? 'Xem PDF/Ảnh' : 'Chi tiết'}</span>
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Footer Modal */}
            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <span className="text-[11px] text-slate-500">
                Thông tin hồ sơ do Chủ tàu gửi lên chỉ dùng để đối chiếu, không được chỉnh sửa.
              </span>
              <button
                type="button"
                onClick={() => setCertDetailTab(null)}
                className="px-4 py-2 bg-teal-700 hover:bg-teal-800 text-white rounded-xl text-xs font-bold cursor-pointer transition"
              >
                Xác nhận đã đọc &amp; Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Lightbox xem phóng to ảnh hiện trường */}
      {previewPhotoUrl && (
        <div
          onClick={() => setPreviewPhotoUrl(null)}
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-w-4xl w-full bg-white rounded-[24px] overflow-hidden shadow-2xl border border-[#dce8f7]"
          >
            <div className="px-4 py-3 bg-gradient-to-r from-[#065fd4] via-[#0c74e8] to-[#1a8df5] text-white flex items-center justify-between gap-2">
              <span className="text-xs font-bold flex items-center gap-2 truncate">
                <Camera className="w-4 h-4 text-[#fde68a] shrink-0" />
                Ảnh hiện trường kiểm tra tại cầu bến — {selectedTrip.vesselName} ({selectedTrip.vesselRegNumber})
              </span>
              <button
                type="button"
                onClick={() => setPreviewPhotoUrl(null)}
                className="p-1.5 rounded-full bg-white/15 hover:bg-white/25 text-white cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="bg-slate-950 flex items-center justify-center max-h-[80vh]">
              <img src={previewPhotoUrl} alt="Ảnh hiện trường phóng to" className="max-h-[78vh] w-auto object-contain" />
            </div>
          </div>
        </div>
      )}

      {/* Modal xem trước Biên bản kiểm tra thực tế chuẩn mẫu */}
      <OfficialFormsModal
        trip={previewTrip}
        vessel={selectedVessel}
        isOpen={showPreviewModal}
        onClose={() => setShowPreviewModal(false)}
        defaultTab="APPENDIX01"
        allowUnmask={true}
      />

      {/* Modal xem trước tệp PDF / Ảnh chứng chỉ thuyền viên & giấy tờ tàu */}
      <DocumentPreviewModal
        isOpen={Boolean(previewDocModal)}
        onClose={() => setPreviewDocModal(null)}
        title={previewDocModal?.title || 'Tài liệu đính kèm'}
        badgeText={previewDocModal?.badgeText}
        fileName={previewDocModal?.fileName}
        fileType={previewDocModal?.fileType}
        fileSize={previewDocModal?.fileSize}
        uploadedAt={previewDocModal?.uploadedAt}
        uploadedByName={previewDocModal?.uploadedByName}
        note={previewDocModal?.note}
        previewUrl={previewDocModal?.previewUrl}
        storageKey={previewDocModal?.storageKey}
        serverUrl={previewDocModal?.serverUrl}
        tripNumber={previewDocModal?.tripNumber}
        docId={previewDocModal?.docId}
        docCategory={previewDocModal?.docCategory}
        emptyTitle={previewDocModal?.emptyTitle}
        emptyDescription={previewDocModal?.emptyDescription}
        metadata={previewDocModal?.metadata}
      />
      <BpPermitViewerModal
        isOpen={Boolean(permitViewerTrip)}
        onClose={() => setPermitViewerTrip(null)}
        trip={permitViewerTrip}
      />
    </div>
  );
};
