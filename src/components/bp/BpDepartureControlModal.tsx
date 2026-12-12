/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import {
  AlertTriangle,
  Camera,
  CameraOff,
  CheckCircle2,
  Eye,
  QrCode,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserPlus,
  X,
  XCircle,
} from 'lucide-react';
import {
  BpPersonCheckItem,
  BpStopReasonCode,
  BpUnlistedPerson,
  QrVerifyOutcomeCode,
  TripRecord,
  UserAccount,
} from '../../types';
import { repository } from '../../services/repository';
import {
  BP_STOP_REASON_OPTIONS,
  formatDateTime,
  formatTime,
} from '../../utils/formatters';
import { normalizeStatus } from '../../utils/userPermissions';
import { BpPermitViewerModal } from './BpPermitViewerModal';

interface BpDepartureControlModalProps {
  isOpen: boolean;
  onClose: () => void;
  trip: TripRecord | null;
  actor: UserAccount;
  onSuccess: (updatedTrip?: TripRecord) => void;
}

interface PermitQrVerificationState {
  scannedCode: string;
  scannedAt: string;
  outcome: QrVerifyOutcomeCode;
  label: string;
  reasonDetail: string;
  hasPermit: boolean;
  matchesVessel: boolean;
  within24h: boolean;
  remainingText: string;
  scannedVesselInfo?: string;
  isFullyValid: boolean;
}

const CORE_ANOMALY_CHIPS: Array<{ value: BpStopReasonCode; label: string }> = [
  { value: 'nghi_buon_lau_gian_lan_thuong_mai', label: 'Nghi buôn lậu' },
  { value: 'hang_cam', label: 'Hàng cấm' },
  { value: 'nguoi_dang_bi_truy_tim_hoac_cam_xuat_canh', label: 'Đối tượng truy nã' },
  { value: 'giay_to_gia', label: 'Giấy tờ giả' },
  { value: 'an_ninh_trat_tu', label: 'Vi phạm an ninh trật tự' },
];

function computeRemaining24hText(trip: TripRecord | undefined): string {
  if (!trip) return 'Không xác định';
  const refIso = trip.orderValidUntil
    ? trip.orderValidUntil
    : trip.issuedAt || trip.sealedAt
    ? new Date(new Date(trip.issuedAt || trip.sealedAt!).getTime() + 24 * 60 * 60 * 1000).toISOString()
    : undefined;
  if (!refIso) return 'Chưa có hạn 24h';
  const diffMs = new Date(refIso).getTime() - Date.now();
  if (isNaN(diffMs)) return 'Không xác định';
  if (diffMs <= 0) return 'Đã quá hạn 24 giờ';
  const totalMinutes = Math.floor(diffMs / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return `Còn ${hours}g ${String(mins).padStart(2, '0')}p`;
}

function extractPermitLookupCode(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return '';
  if (trimmed.includes('/xac-thuc-lenh/')) {
    const part = trimmed.split('/xac-thuc-lenh/').pop() || '';
    return decodeURIComponent(part.split(/[?#]/)[0]).trim();
  }
  try {
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      const u = new URL(trimmed);
      const param = u.searchParams.get('code') || u.searchParams.get('id');
      if (param) return param.trim();
    }
  } catch {
    // ignore URL parse error
  }
  return trimmed;
}

function buildPermitQrVerification(
  trip: TripRecord,
  rawCode: string
): PermitQrVerificationState {
  const trimmed = extractPermitLookupCode(rawCode);
  const res = repository.verifyPermitByCode(trimmed);
  const scannedTrip = res.trip;

  const hasPermit =
    Boolean(scannedTrip?.orderNumber) &&
    res.outcome !== 'KHONG_TON_TAI' &&
    res.outcome !== 'DA_THU_HOI';

  const matchesVessel =
    Boolean(scannedTrip) &&
    scannedTrip!.id === trip.id &&
    scannedTrip!.vesselId === trip.vesselId &&
    scannedTrip!.vesselRegNumber === trip.vesselRegNumber;

  const within24h = res.outcome === 'HOP_LE' && res.isValid;
  const isFullyValid = hasPermit && matchesVessel && within24h;

  let reasonDetail = res.reasonDetail;
  if (scannedTrip && !matchesVessel) {
    reasonDetail = `Sai phương tiện / sai chuyến: Mã QR thuộc tàu ${scannedTrip.vesselName} (${scannedTrip.vesselRegNumber} · ${scannedTrip.tripNumber}), không khớp tàu ${trip.vesselName} (${trip.vesselRegNumber}).`;
  } else if (!hasPermit) {
    reasonDetail =
      res.outcome === 'DA_THU_HOI'
        ? `Giấy phép đã bị thu hồi / hủy hiệu lực. ${res.reasonDetail}`
        : `Tàu không có Giấy phép hợp lệ tương ứng với mã "${trimmed}".`;
  } else if (!within24h) {
    reasonDetail = res.reasonDetail;
  }

  return {
    scannedCode: trimmed,
    scannedAt: new Date().toISOString(),
    outcome: res.outcome,
    label: !matchesVessel && scannedTrip ? 'Sai tàu / Sai chuyến' : res.label,
    reasonDetail,
    hasPermit,
    matchesVessel,
    within24h,
    remainingText: within24h
      ? computeRemaining24hText(scannedTrip)
      : res.outcome === 'HET_HIEU_LUC'
      ? 'Quá hạn 24 giờ'
      : res.outcome === 'TAM_DINH_CHI'
      ? 'Đang Tạm đình chỉ'
      : res.outcome === 'DA_THU_HOI'
      ? 'Đã thu hồi'
      : 'Không hiệu lực',
    scannedVesselInfo: scannedTrip
      ? `${scannedTrip.vesselName} (${scannedTrip.vesselRegNumber})`
      : undefined,
    isFullyValid,
  };
}

export const BpDepartureControlModal: React.FC<BpDepartureControlModalProps> = ({
  isOpen,
  onClose,
  trip,
  actor,
  onSuccess,
}) => {
  // Nội dung 1: Giấy phép (Quét QR + Xem giấy phép + Tự kiểm tra hợp lệ)
  const [permitCodeInput, setPermitCodeInput] = useState('');
  const [permitQrResult, setPermitQrResult] = useState<PermitQrVerificationState | null>(null);
  const [showPermitModal, setShowPermitModal] = useState(false);

  // Camera QR Scanner (dùng chung cho QR Giấy phép hoặc QR CCCD, không bật đồng thời)
  const [activeCameraMode, setActiveCameraMode] = useState<'NONE' | 'PERMIT_QR' | 'CCCD_QR'>('NONE');
  const [cameraError, setCameraError] = useState('');
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const cameraModeRef = useRef<'NONE' | 'PERMIT_QR' | 'CCCD_QR'>('NONE');
  const readerDomId = 'bp-departure-qr-reader';

  // Nội dung 2: Người trên tàu (Tích có mặt / Quét CCCD / Người ngoài DS / Đổi thuyền viên)
  const [cccdInput, setCccdInput] = useState('');
  const [scanFeedback, setScanFeedback] = useState<{ type: 'ok' | 'warn'; text: string } | null>(null);
  const [paxSearch, setPaxSearch] = useState('');
  const [checklist, setChecklist] = useState<BpPersonCheckItem[]>([]);
  const [unlistedPeople, setUnlistedPeople] = useState<BpUnlistedPerson[]>([]);
  const [crewChanged, setCrewChanged] = useState(false);
  const [crewChangeNote, setCrewChangeNote] = useState('');

  // Form thêm người ngoài danh sách (R12)
  const [showUnlistedForm, setShowUnlistedForm] = useState(false);
  const [newUnlistedName, setNewUnlistedName] = useState('');
  const [newUnlistedId, setNewUnlistedId] = useState('');
  const [newUnlistedYear, setNewUnlistedYear] = useState('1990');
  const [newUnlistedType, setNewUnlistedType] = useState<'PASSENGER' | 'CREW'>('PASSENGER');
  const [newUnlistedNote, setNewUnlistedNote] = useState('');

  // Nội dung 3: Kiểm tra bất thường
  const [hasAnomaly, setHasAnomaly] = useState(false);
  const [anomalyCategory, setAnomalyCategory] = useState<BpStopReasonCode>(
    'nghi_buon_lau_gian_lan_thuong_mai'
  );
  const [soBienBanNgoai, setSoBienBanNgoai] = useState('');
  const [anomalyDescription, setAnomalyDescription] = useState('');
  const [anomalyPhotos, setAnomalyPhotos] = useState<string[]>([]);

  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const loggedAccessRef = useRef<string | null>(null);
  const permitSectionRef = useRef<HTMLElement | null>(null);
  const peopleSectionRef = useRef<HTMLElement | null>(null);
  const anomalySectionRef = useRef<HTMLElement | null>(null);
  const checklistRef = useRef<BpPersonCheckItem[]>([]);

  useEffect(() => {
    checklistRef.current = checklist;
  }, [checklist]);

  useEffect(() => {
    cameraModeRef.current = activeCameraMode;
  }, [activeCameraMode]);

  const stopCamera = useCallback(async () => {
    const inst = scannerRef.current;
    scannerRef.current = null;
    if (inst) {
      try {
        await inst.stop();
      } catch {
        // ignore if already stopped
      }
      try {
        inst.clear();
      } catch {
        // ignore
      }
    }
    setActiveCameraMode('NONE');
  }, []);

  useEffect(() => {
    if (!isOpen || !trip) {
      loggedAccessRef.current = null;
      void stopCamera();
      return;
    }

    const defaultCheckedAt = new Date().toISOString();

    const crewItems: BpPersonCheckItem[] = (trip.crewMembers || []).map((c, idx) => ({
      personId: c.crewId || `CREW-${idx}`,
      personType: 'CREW',
      fullName: c.fullName,
      positionTitle: c.positionTitle,
      idNumber: c.certNumber,
      isOnboard: true,
      boarded: true,
      absent: false,
      checkedAt: defaultCheckedAt,
      scanMethod: 'MANUAL',
    }));

    const paxItems: BpPersonCheckItem[] = (trip.passengers || []).map((p, idx) => ({
      personId: p.id || `PAX-${idx}`,
      personType: 'PASSENGER',
      fullName: p.fullName,
      idNumber: p.idNumber,
      birthYear: p.birthYear,
      isOnboard: true,
      boarded: true,
      absent: false,
      checkedAt: defaultCheckedAt,
      scanMethod: 'MANUAL',
    }));

    const initialCode = (trip.orderNumber || trip.verificationCode || trip.tripNumber || '').trim();

    setChecklist([...crewItems, ...paxItems]);
    setUnlistedPeople([]);
    setCrewChanged(false);
    setCrewChangeNote('');
    setPermitCodeInput(initialCode);
    setPermitQrResult(initialCode ? buildPermitQrVerification(trip, initialCode) : null);
    setShowPermitModal(false);
    setCameraError('');
    setCccdInput('');
    setScanFeedback(null);
    setPaxSearch('');
    setShowUnlistedForm(false);
    setNewUnlistedName('');
    setNewUnlistedId('');
    setNewUnlistedYear('1990');
    setNewUnlistedType('PASSENGER');
    setNewUnlistedNote('');
    setHasAnomaly(false);
    setAnomalyCategory('nghi_buon_lau_gian_lan_thuong_mai');
    setSoBienBanNgoai('');
    setAnomalyDescription('');
    setAnomalyPhotos([]);
    setError('');
    setSubmitting(false);

    if (
      (actor.role === 'BP_TRUC' || actor.role === 'BP_CHIHUY' || actor.role === 'ADMIN') &&
      loggedAccessRef.current !== trip.id
    ) {
      loggedAccessRef.current = trip.id;
      repository.logPersonalDataAccess({
        hoSoId: trip.id,
        lyDo: 'Biên phòng đối chiếu đầy đủ danh sách thuyền viên/hành khách khi kiểm soát xuất bến',
        actor,
      });
    }

    return () => {
      void stopCamera();
    };
  }, [isOpen, trip?.id, actor, stopCamera]);

  const shiftValidation = useMemo(() => {
    if (!trip) return { allowed: false, reason: '' };
    return repository.validateShiftAndPortForAction(actor, trip.departurePortId);
  }, [actor, trip]);

  const verifyPermitQrCode = useCallback(
    (rawCode: string) => {
      if (!trip) return;
      const trimmed = extractPermitLookupCode(rawCode);
      if (!trimmed) {
        setError('Vui lòng quét mã QR hoặc nhập số Giấy phép / mã tra cứu.');
        return;
      }
      setError('');
      setPermitCodeInput(trimmed);
      setPermitQrResult(buildPermitQrVerification(trip, trimmed));
    },
    [trip]
  );

  const matchAndMarkCccd = useCallback((rawInput: string) => {
    const raw = rawInput.trim();
    if (!raw) return;
    // Chuẩn QR CCCD gắn chip Việt Nam: sốCCCD|sốCMND|Họ tên|ddMMyyyy|Giới tính|Địa chỉ|Ngày cấp
    const parts = raw.split('|').map((s) => s.trim());
    const idToken = (parts[0] || '').toLowerCase();
    const nameToken = (parts[2] || raw).toLowerCase();
    const dobToken = parts[3] || '';
    const parsedYear =
      dobToken.length === 8 ? dobToken.slice(4, 8) : dobToken.length === 4 ? dobToken : '';
    const nowIso = new Date().toISOString();

    const currentList = checklistRef.current;
    const matched = currentList.find((item) => {
      const matchId =
        Boolean(item.idNumber) &&
        Boolean(idToken) &&
        item.idNumber!.toLowerCase().includes(idToken);
      const matchName =
        Boolean(nameToken) && item.fullName.toLowerCase().includes(nameToken);
      return matchId || matchName;
    });

    if (matched) {
      setChecklist((prev) =>
        prev.map((item) =>
          item.personId === matched.personId
            ? {
                ...item,
                isOnboard: true,
                boarded: true,
                absent: false,
                checkedAt: nowIso,
                scannedAt: nowIso,
                scanMethod: 'QR_CCCD',
              }
            : item
        )
      );
      setScanFeedback({
        type: 'ok',
        text: `Khớp căn cước: ${matched.fullName} (${matched.idNumber || matched.positionTitle || 'TV'}). Đã tích có mặt lúc ${formatTime(nowIso)}.`,
      });
      setCccdInput('');
    } else {
      setScanFeedback({
        type: 'warn',
        text: `Không tìm thấy "${parts[2] || raw}" (${parts[0] || 'CCCD'}) trong danh sách đã cấp phép. Nếu người này có mặt trên tàu, hãy thêm vào "Người ngoài danh sách" để trả Chủ tàu điều chỉnh.`,
      });
      setShowUnlistedForm(true);
      if (parts[0]) setNewUnlistedId(parts[0]);
      if (parts[2]) setNewUnlistedName(parts[2]);
      if (parsedYear && /^\d{4}$/.test(parsedYear)) setNewUnlistedYear(parsedYear);
    }
  }, []);

  const startCamera = async (mode: 'PERMIT_QR' | 'CCCD_QR') => {
    setCameraError('');
    if (activeCameraMode === mode) {
      await stopCamera();
      return;
    }
    await stopCamera();
    setActiveCameraMode(mode);

    window.setTimeout(async () => {
      try {
        const el = document.getElementById(readerDomId);
        if (!el) return;
        const qr = new Html5Qrcode(readerDomId);
        scannerRef.current = qr;
        await qr.start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 230, height: 230 } },
          (decodedText) => {
            if (cameraModeRef.current === 'PERMIT_QR') {
              verifyPermitQrCode(decodedText);
              void stopCamera();
            } else if (cameraModeRef.current === 'CCCD_QR') {
              matchAndMarkCccd(decodedText);
              void stopCamera();
            }
          },
          () => {
            // ignore frame decode miss
          }
        );
      } catch (err) {
        setCameraError(
          err instanceof Error
            ? `Không thể bật camera (${err.message}). Cán bộ có thể nhập/dán mã trực tiếp bên dưới.`
            : 'Không thể bật camera thiết bị. Vui lòng nhập mã trực tiếp.'
        );
        await stopCamera();
      }
    }, 120);
  };

  const filteredChecklist = useMemo(() => {
    const q = paxSearch.trim().toLowerCase();
    if (!q) return checklist;
    return checklist.filter((item) =>
      `${item.fullName} ${item.idNumber || ''} ${item.positionTitle || ''}`.toLowerCase().includes(q)
    );
  }, [checklist, paxSearch]);

  if (!isOpen || !trip) return null;

  const vessel = repository.getVesselById(trip.vesselId);
  const crewList = checklist.filter((c) => c.personType === 'CREW');
  const paxList = checklist.filter((c) => c.personType === 'PASSENGER');
  const onboardCrew = crewList.filter((c) => c.isOnboard).length;
  const onboardPax = paxList.filter((c) => c.isOnboard).length;
  const explicitlyAbsentCount = checklist.filter((c) => c.absent).length;
  const totalListed = checklist.length;
  const totalListedOnboard = onboardCrew + onboardPax;
  const totalOnboard = totalListedOnboard + unlistedPeople.length;
  const effectiveAbsentCount = Math.max(explicitlyAbsentCount, totalListed - totalListedOnboard);
  const maxAllowed = (vessel?.maxPassengers || trip.passengerCount) + (trip.crewMembers?.length || 0);

  // Điều kiện của 3 nội dung kiểm tra:
  // 1. Giấy phép: đã quét QR, có GP, đúng tàu, còn hiệu lực 24h
  const permitCheckPassed = Boolean(permitQrResult?.isFullyValid);
  const permitCheckFailed = Boolean(permitQrResult && !permitQrResult.isFullyValid);

  // 2. Người trên tàu: không có người ngoài DS, không đổi thuyền viên, không vượt sức chở, và đã điểm danh >= 1 người
  const hasUnlistedOrCrewSwap =
    unlistedPeople.length > 0 ||
    crewChanged ||
    totalOnboard > totalListed ||
    totalOnboard > maxAllowed;
  const peopleCheckPassed =
    !hasUnlistedOrCrewSwap && (totalListed === 0 || totalOnboard > 0);

  // 3. Bất thường: không có bất thường
  const anomalyCheckPassed = !hasAnomaly;

  const allThreePassed = permitCheckPassed && peopleCheckPassed && anomalyCheckPassed;

  const setItemState = (personId: string, state: 'ONBOARD' | 'ABSENT' | 'RESET') => {
    const nowIso = new Date().toISOString();
    setChecklist((prev) =>
      prev.map((item) => {
        if (item.personId !== personId) return item;
        if (state === 'ONBOARD') {
          return {
            ...item,
            isOnboard: true,
            boarded: true,
            absent: false,
            checkedAt: nowIso,
            scanMethod: 'MANUAL',
          };
        }
        if (state === 'ABSENT') {
          return {
            ...item,
            isOnboard: false,
            boarded: false,
            absent: true,
            checkedAt: nowIso,
            scanMethod: 'MANUAL',
          };
        }
        return {
          ...item,
          isOnboard: false,
          boarded: false,
          absent: false,
          checkedAt: undefined,
          scanMethod: undefined,
        };
      })
    );
  };

  const handleMarkAllOnboard = () => {
    const nowIso = new Date().toISOString();
    setChecklist((prev) =>
      prev.map((item) => ({
        ...item,
        isOnboard: true,
        boarded: true,
        absent: false,
        checkedAt: nowIso,
        scanMethod: 'MANUAL',
      }))
    );
    setScanFeedback({
      type: 'ok',
      text: `Đã tích có mặt đủ ${checklist.length} thuyền viên & hành khách theo danh sách.`,
    });
  };

  const handleFlagCrewSwap = (crewItem: BpPersonCheckItem) => {
    setCrewChanged(true);
    const label = `${crewItem.positionTitle || 'Thuyền viên'} ${crewItem.fullName}`;
    setCrewChangeNote((prev) => {
      if (!prev.trim()) return `Đổi ${label}`;
      if (prev.includes(crewItem.fullName)) return prev;
      return `${prev}; Đổi ${label}`;
    });
    setItemState(crewItem.personId, 'ABSENT');
    setScanFeedback({
      type: 'warn',
      text: `Đã ghi nhận đổi thuyền viên (${label}) — Cần trả Chủ tàu điều chỉnh hồ sơ.`,
    });
  };

  const handleCccdFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    matchAndMarkCccd(cccdInput);
  };

  const handleAddUnlistedPerson = () => {
    if (!newUnlistedName.trim() || !newUnlistedId.trim()) {
      setError('Vui lòng nhập đầy đủ Họ tên và Số CCCD/Hộ chiếu của người ngoài danh sách.');
      return;
    }
    setError('');
    setUnlistedPeople((prev) => [
      ...prev,
      {
        fullName: newUnlistedName.trim(),
        idNumber: newUnlistedId.trim(),
        birthYear: Number(newUnlistedYear) || undefined,
        personType: newUnlistedType,
        note: newUnlistedNote.trim() || 'Phát hiện qua kiểm soát thực tế tại bến',
      },
    ]);
    if (newUnlistedType === 'CREW') {
      setCrewChanged(true);
    }
    setNewUnlistedName('');
    setNewUnlistedId('');
    setNewUnlistedNote('');
    setShowUnlistedForm(false);
  };

  const handlePhotoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    const slots = Math.max(0, 3 - anomalyPhotos.length);
    files.slice(0, slots).forEach((file) => {
      if (file.size > 4 * 1024 * 1024) {
        setError('Mỗi ảnh biên bản/hiện trường tối đa 4 MB.');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          setAnomalyPhotos((prev) => [...prev.slice(0, 2), reader.result as string]);
        }
      };
      reader.readAsDataURL(file);
    });
    e.target.value = '';
  };

  const executeDecision = (action: 'CHO_XUAT_BEN' | 'TRA_CHU_TAU_R12' | 'TAM_GIU_BIEN_PHONG') => {
    setError('');
    if (!shiftValidation.allowed) {
      setError(shiftValidation.reason || 'Bạn không có quyền thao tác ở ca trực/bến này.');
      return;
    }

    if (action === 'CHO_XUAT_BEN') {
      if (!permitCheckPassed) {
        setError(
          'Nội dung 1 (Giấy phép) chưa đạt: phải quét mã QR xác thực có Giấy phép, đúng tàu và còn hiệu lực 24 giờ. Nếu không hợp lệ thì không cho xuất bến, chủ tàu phải làm lại thủ tục.'
        );
        return;
      }
      if (hasUnlistedOrCrewSwap) {
        setError(
          'Nội dung 2 (Người trên tàu) phát hiện người ngoài danh sách hoặc đổi thuyền viên — phải bấm "Trả Chủ tàu điều chỉnh".'
        );
        return;
      }
      if (totalListed > 0 && totalOnboard <= 0) {
        setError(
          'Vui lòng tích có mặt từng người / quét căn cước (hoặc bấm "Đánh dấu đủ tất cả") để ghi nhận số người thực tế trước khi cho xuất bến.'
        );
        return;
      }
      if (hasAnomaly) {
        setError(
          'Nội dung 3 (Bất thường) đang có dấu hiệu vi phạm — không thể cho xuất bến, hãy chọn "Tạm giữ".'
        );
        return;
      }
    }

    if (action === 'TAM_GIU_BIEN_PHONG' && anomalyDescription.trim().length < 5) {
      setHasAnomaly(true);
      setError('Vui lòng chọn loại bất thường và nhập mô tả chi tiết (≥ 5 ký tự) rồi bấm lại "Tạm giữ".');
      anomalySectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }

    // Tự động đánh dấu vắng mặt những người chưa tích có mặt khi bấm CHO_XUAT_BEN để dữ liệu TKCN rõ ràng
    const finalizedChecklist =
      action === 'CHO_XUAT_BEN'
        ? checklist.map((item) =>
            item.isOnboard
              ? item
              : {
                  ...item,
                  isOnboard: false,
                  boarded: false,
                  absent: true,
                }
          )
        : checklist;

    setSubmitting(true);
    const res = repository.submitBpDepartureControl(trip.id, actor, {
      qrVerified: permitCheckPassed,
      scannedQrCode: permitQrResult?.scannedCode || permitCodeInput.trim() || undefined,
      permitQrChecks: permitQrResult
        ? {
            hasPermit: permitQrResult.hasPermit,
            matchesVessel: permitQrResult.matchesVessel,
            within24h: permitQrResult.within24h,
            outcome: permitQrResult.outcome,
          }
        : undefined,
      permitStatusAtCheck: normalizeStatus(trip.status),
      scheduledTotalPeople: totalListed,
      actualTotalPeople: totalOnboard,
      actualCrewCount: onboardCrew,
      actualPassengerCount: onboardPax,
      absentCount: effectiveAbsentCount,
      crewChanged,
      crewChangeNote: crewChangeNote.trim() || undefined,
      checklist: finalizedChecklist,
      unlistedPeople,
      hasAnomaly: action === 'TAM_GIU_BIEN_PHONG' ? true : hasAnomaly,
      anomalyCategory: action === 'TAM_GIU_BIEN_PHONG' || hasAnomaly ? anomalyCategory : undefined,
      anomalyDescription:
        action === 'TAM_GIU_BIEN_PHONG' || hasAnomaly ? anomalyDescription.trim() : undefined,
      soBienBanNgoai: soBienBanNgoai.trim() || undefined,
      anomalyPhotos,
      action,
    });
    setSubmitting(false);

    if (!res.success) {
      setError(res.error || 'Không thể lưu kết quả kiểm soát xuất bến.');
      return;
    }
    void stopCamera();
    onSuccess(res.trip);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/75 p-0 sm:p-3 backdrop-blur-xs">
      <div className="w-full sm:max-w-5xl rounded-t-2xl sm:rounded-2xl bg-white shadow-2xl border border-slate-200 max-h-[92dvh] sm:max-h-[90vh] flex flex-col overflow-hidden">
        {/* Header gọn gàng */}
        <div className="flex items-center justify-between gap-2 px-3.5 sm:px-4 py-2.5 bg-[#07244d] text-white shrink-0">
          <div className="min-w-0 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-[10px] sm:text-[11px] uppercase tracking-wider text-sky-300 font-bold whitespace-nowrap">
              Cán bộ trực Biên phòng · Kiểm soát xuất bến
            </span>
            <span className="text-sky-400/60 hidden sm:inline" aria-hidden="true">|</span>
            <h3 className="text-xs sm:text-sm font-extrabold truncate">
              {trip.vesselName} ({trip.vesselRegNumber}) · {trip.departurePortName} → {trip.arrivalPortName}
            </h3>
          </div>
          <button
            type="button"
            onClick={() => {
              void stopCamera();
              onClose();
            }}
            className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg hover:bg-white/10 cursor-pointer shrink-0 transition"
            aria-label="Đóng"
          >
            <X className="w-4.5 h-4.5" />
          </button>
        </div>

        {/* Thanh tổng quan 3 bước (1) - (2) - (3) với màu nền phân tách rõ ràng */}
        <div className="px-3 sm:px-3.5 py-2.5 border-b border-slate-200 bg-slate-100/95 flex flex-wrap items-stretch gap-2.5 text-[11px] sm:text-xs shrink-0">
          <button
            type="button"
            onClick={() => permitSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            className={`flex-1 basis-[175px] min-w-[155px] px-3 py-2 rounded-xl border flex items-center justify-between gap-2 text-left cursor-pointer transition-all duration-150 hover:-translate-y-0.5 active:translate-y-0 ${
              permitCheckPassed
                ? 'bg-gradient-to-r from-emerald-700 to-teal-700 border-emerald-800 text-white shadow-[0_8px_18px_-4px_rgba(4,120,87,0.52),0_3px_8px_-2px_rgba(4,120,87,0.32)] hover:shadow-[0_10px_22px_-4px_rgba(4,120,87,0.62)]'
                : permitCheckFailed
                ? 'bg-gradient-to-r from-red-600 to-rose-700 border-red-800 text-white shadow-[0_8px_18px_-4px_rgba(220,38,38,0.52),0_3px_8px_-2px_rgba(220,38,38,0.32)] hover:shadow-[0_10px_22px_-4px_rgba(220,38,38,0.62)]'
                : 'bg-gradient-to-r from-[#0f3b7a] to-[#1d5bbf] border-[#0b2f63] text-white shadow-[0_8px_18px_-4px_rgba(15,59,122,0.48),0_3px_8px_-2px_rgba(29,91,191,0.32)] hover:shadow-[0_10px_22px_-4px_rgba(15,59,122,0.6)]'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`w-5.5 h-5.5 rounded-full text-[11px] font-black font-mono flex items-center justify-center shrink-0 bg-white shadow-sm ${
                  permitCheckPassed
                    ? 'text-emerald-800'
                    : permitCheckFailed
                    ? 'text-red-700'
                    : 'text-[#0f3b7a]'
                }`}
              >
                1
              </span>
              <span className="font-extrabold text-white truncate">Giấy phép</span>
            </div>
            <span className="px-2 py-0.5 rounded-md bg-white/18 border border-white/25 text-white font-bold truncate shrink-0">
              {permitCheckPassed
                ? '✓ Hợp lệ'
                : permitCheckFailed
                ? '✕ Không hợp lệ'
                : 'Chưa quét QR'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => peopleSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            className={`flex-1 basis-[175px] min-w-[155px] px-3 py-2 rounded-xl border flex items-center justify-between gap-2 text-left cursor-pointer transition-all duration-150 hover:-translate-y-0.5 active:translate-y-0 ${
              hasUnlistedOrCrewSwap
                ? 'bg-gradient-to-r from-amber-600 to-orange-600 border-amber-700 text-white shadow-[0_8px_18px_-4px_rgba(217,119,6,0.52),0_3px_8px_-2px_rgba(217,119,6,0.32)] hover:shadow-[0_10px_22px_-4px_rgba(217,119,6,0.62)]'
                : peopleCheckPassed
                ? 'bg-gradient-to-r from-emerald-700 to-teal-700 border-emerald-800 text-white shadow-[0_8px_18px_-4px_rgba(4,120,87,0.52),0_3px_8px_-2px_rgba(4,120,87,0.32)] hover:shadow-[0_10px_22px_-4px_rgba(4,120,87,0.62)]'
                : 'bg-gradient-to-r from-indigo-700 to-violet-700 border-indigo-800 text-white shadow-[0_8px_18px_-4px_rgba(67,56,202,0.48),0_3px_8px_-2px_rgba(109,40,217,0.32)] hover:shadow-[0_10px_22px_-4px_rgba(67,56,202,0.6)]'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`w-5.5 h-5.5 rounded-full text-[11px] font-black font-mono flex items-center justify-center shrink-0 bg-white shadow-sm ${
                  hasUnlistedOrCrewSwap
                    ? 'text-amber-700'
                    : peopleCheckPassed
                    ? 'text-emerald-800'
                    : 'text-indigo-800'
                }`}
              >
                2
              </span>
              <span className="font-extrabold text-white truncate">Người trên tàu</span>
            </div>
            <span className="px-2 py-0.5 rounded-md bg-white/18 border border-white/25 text-white font-bold font-mono tabular-nums truncate shrink-0">
              {hasUnlistedOrCrewSwap
                ? 'Trả Chủ tàu'
                : peopleCheckPassed
                ? `✓ ${totalOnboard}/${totalListed}`
                : 'Chưa điểm danh'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => anomalySectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            className={`flex-1 basis-[175px] min-w-[155px] px-3 py-2 rounded-xl border flex items-center justify-between gap-2 text-left cursor-pointer transition-all duration-150 hover:-translate-y-0.5 active:translate-y-0 ${
              hasAnomaly
                ? 'bg-gradient-to-r from-red-600 to-rose-700 border-red-800 text-white shadow-[0_8px_18px_-4px_rgba(220,38,38,0.52),0_3px_8px_-2px_rgba(220,38,38,0.32)] hover:shadow-[0_10px_22px_-4px_rgba(220,38,38,0.62)]'
                : 'bg-gradient-to-r from-slate-700 to-slate-800 border-slate-900 text-white shadow-[0_8px_18px_-4px_rgba(30,41,59,0.48),0_3px_8px_-2px_rgba(15,23,42,0.32)] hover:shadow-[0_10px_22px_-4px_rgba(30,41,59,0.6)]'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`w-5.5 h-5.5 rounded-full text-[11px] font-black font-mono flex items-center justify-center shrink-0 bg-white shadow-sm ${
                  hasAnomaly ? 'text-red-700' : 'text-slate-800'
                }`}
              >
                3
              </span>
              <span className="font-extrabold text-white truncate">Bất thường</span>
            </div>
            <span className="px-2 py-0.5 rounded-md bg-white/18 border border-white/25 text-white font-bold truncate shrink-0">
              {hasAnomaly ? 'Phát hiện' : '✓ Không'}
            </span>
          </button>
        </div>

        {/* Nội dung chính — Có thanh trượt dọc rõ ràng khi vượt quá chiều cao modal */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bp-modal-scroll bg-slate-50/80 p-2.5 sm:p-3.5 space-y-2.5 text-xs">
          {!shiftValidation.allowed && (
            <div className="rounded-xl border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-900 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-rose-700" />
              <span>{shiftValidation.reason}</span>
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-red-300 bg-red-50 px-3 py-2 text-xs font-semibold text-red-900 flex items-center gap-2">
              <XCircle className="w-4 h-4 shrink-0 text-red-700" />
              <span>{error}</span>
            </div>
          )}

          {/* Camera QR Viewport (chỉ hiển thị khi bật camera) */}
          {activeCameraMode !== 'NONE' && (
            <div className="rounded-xl border border-sky-300 bg-slate-900 p-2.5 space-y-2">
              <div className="flex items-center justify-between text-white text-xs">
                <span className="font-bold flex items-center gap-1.5">
                  <Camera className="w-4 h-4 text-sky-400" />
                  {activeCameraMode === 'PERMIT_QR'
                    ? 'Đang quét mã QR Giấy phép rời cảng...'
                    : 'Đang quét mã QR trên Căn cước công dân (CCCD)...'}
                </span>
                <button
                  type="button"
                  onClick={() => void stopCamera()}
                  className="px-2.5 py-1 rounded bg-white/15 hover:bg-white/25 text-white font-semibold flex items-center gap-1 cursor-pointer"
                >
                  <CameraOff className="w-3.5 h-3.5" />
                  Tắt camera
                </button>
              </div>
              <div
                id={readerDomId}
                className="w-full max-w-sm mx-auto rounded-lg overflow-hidden bg-black min-h-[200px]"
              />
            </div>
          )}

          {cameraError && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-950">
              {cameraError}
            </div>
          )}

          {/* ============================================================== */}
          {/* MỤC (1): GIẤY PHÉP RỜI CẢNG (QUÉT MÃ QR XÁC THỰC)              */}
          {/* ============================================================== */}
          <section
            ref={permitSectionRef}
            className={`rounded-xl border shadow-xs overflow-hidden transition-colors ${
              permitCheckPassed
                ? 'border-emerald-300 bg-white'
                : permitCheckFailed
                ? 'border-red-300 bg-red-50/20'
                : 'border-blue-200 bg-white'
            }`}
          >
            <div
              className={`px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 ${
                permitCheckPassed
                  ? 'bg-emerald-100/75 border-emerald-200'
                  : permitCheckFailed
                  ? 'bg-red-100/80 border-red-200'
                  : 'bg-blue-100/70 border-blue-200'
              }`}
            >
              <div className="flex items-center gap-2 font-extrabold text-[#07244d] min-w-0">
                <span
                  className={`w-5 h-5 rounded-md text-white text-[11px] font-mono flex items-center justify-center shrink-0 ${
                    permitCheckPassed
                      ? 'bg-emerald-600'
                      : permitCheckFailed
                      ? 'bg-red-600'
                      : 'bg-blue-700'
                  }`}
                >
                  1
                </span>
                <span className="truncate">Giấy phép rời cảng — Quét mã QR xác thực</span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowPermitModal(true)}
                  className="min-h-[28px] px-2.5 py-0.5 rounded-lg bg-[#0d62e8] hover:bg-[#0950bf] text-white text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer shadow-xs transition whitespace-nowrap"
                >
                  <Eye className="w-3.5 h-3.5 shrink-0" />
                  <span>Xem giấy phép</span>
                </button>
                {permitQrResult ? (
                  <span
                    className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold border whitespace-nowrap ${
                      permitQrResult.isFullyValid
                        ? 'bg-emerald-100/80 text-emerald-800 border-emerald-300'
                        : 'bg-red-100 text-red-800 border-red-300'
                    }`}
                  >
                    {permitQrResult.isFullyValid ? '✓ Hợp lệ' : `✕ ${permitQrResult.label}`}
                  </span>
                ) : (
                  <span className="text-[11px] font-semibold text-slate-500">Chờ quét QR</span>
                )}
              </div>
            </div>

            <div className="p-2.5 flex flex-col gap-2">
              <div className="flex flex-wrap lg:flex-nowrap items-center gap-2">
                {/* Ô nhập mã & nút quét QR */}
                <div className="flex items-center gap-1.5 flex-1 basis-[280px] min-w-[230px]">
                  <input
                    type="text"
                    value={permitCodeInput}
                    onChange={(e) => setPermitCodeInput(e.target.value)}
                    placeholder="Nhập / quét mã QR Giấy phép..."
                    className="flex-1 min-w-0 min-h-[36px] px-2.5 rounded-lg border border-slate-300 text-xs font-mono focus:border-[#0d62e8] focus:ring-2 focus:ring-[#0d62e8]/15 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void startCamera('PERMIT_QR')}
                    className={`min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer border whitespace-nowrap shrink-0 transition ${
                      activeCameraMode === 'PERMIT_QR'
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-sky-50 text-sky-900 border-sky-300 hover:bg-sky-100'
                    }`}
                  >
                    <Camera className="w-3.5 h-3.5 shrink-0" />
                    <span>{activeCameraMode === 'PERMIT_QR' ? 'Đang quét' : 'Quét QR'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => verifyPermitQrCode(permitCodeInput)}
                    className="min-h-[36px] px-2.5 py-1 rounded-lg bg-[#07244d] hover:bg-slate-900 text-white text-[11px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap shrink-0 transition"
                  >
                    <QrCode className="w-3.5 h-3.5 shrink-0" />
                    <span>Kiểm tra</span>
                  </button>
                </div>

                {/* 3 tiêu chí đối chiếu Giấy phép nằm gọn cùng 1 hàng trên màn hình rộng */}
                {permitQrResult && (
                  <div className="flex flex-wrap items-stretch gap-1.5 flex-[1.25_1_360px] min-w-0">
                    <div
                      className={`flex-1 basis-[115px] min-w-[110px] rounded-lg border px-2 py-1 flex items-center gap-1.5 ${
                        permitQrResult.hasPermit
                          ? 'bg-emerald-50/70 border-emerald-200'
                          : 'bg-red-50 border-red-300'
                      }`}
                    >
                      {permitQrResult.hasPermit ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                      ) : (
                        <XCircle className="w-3.5 h-3.5 text-red-700 shrink-0" />
                      )}
                      <div className="min-w-0 leading-tight">
                        <p className={`text-[10px] font-extrabold truncate ${permitQrResult.hasPermit ? 'text-emerald-900' : 'text-red-900'}`}>
                          Có Giấy phép
                        </p>
                        <p className="font-mono text-[10px] text-slate-700 truncate" title={permitQrResult.scannedCode}>
                          {permitQrResult.hasPermit ? permitQrResult.scannedCode : 'Không có / thu hồi'}
                        </p>
                      </div>
                    </div>

                    <div
                      className={`flex-1 basis-[125px] min-w-[115px] rounded-lg border px-2 py-1 flex items-center gap-1.5 ${
                        permitQrResult.matchesVessel
                          ? 'bg-emerald-50/70 border-emerald-200'
                          : 'bg-red-50 border-red-300'
                      }`}
                    >
                      {permitQrResult.matchesVessel ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                      ) : (
                        <XCircle className="w-3.5 h-3.5 text-red-700 shrink-0" />
                      )}
                      <div className="min-w-0 leading-tight">
                        <p className={`text-[10px] font-extrabold truncate ${permitQrResult.matchesVessel ? 'text-emerald-900' : 'text-red-900'}`}>
                          Đúng tàu ({trip.vesselRegNumber})
                        </p>
                        <p className="text-[10px] text-slate-700 truncate">
                          {permitQrResult.matchesVessel
                            ? `${trip.vesselName} · Khớp`
                            : permitQrResult.scannedVesselInfo
                            ? `QR: ${permitQrResult.scannedVesselInfo}`
                            : 'Sai phương tiện'}
                        </p>
                      </div>
                    </div>

                    <div
                      className={`flex-1 basis-[105px] min-w-[100px] rounded-lg border px-2 py-1 flex items-center gap-1.5 ${
                        permitQrResult.within24h
                          ? 'bg-emerald-50/70 border-emerald-200'
                          : 'bg-red-50 border-red-300'
                      }`}
                    >
                      {permitQrResult.within24h ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                      ) : (
                        <XCircle className="w-3.5 h-3.5 text-red-700 shrink-0" />
                      )}
                      <div className="min-w-0 leading-tight">
                        <p className={`text-[10px] font-extrabold truncate ${permitQrResult.within24h ? 'text-emerald-900' : 'text-red-900'}`}>
                          Hiệu lực 24h
                        </p>
                        <p className="font-mono tabular-nums text-[10px] text-slate-700 truncate">
                          {permitQrResult.remainingText}
                        </p>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {trip.orderNumber && !permitQrResult && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 border border-slate-200 px-2.5 py-1.5 text-[11px]">
                  <span className="text-slate-600">
                    Số GP: <strong className="font-mono text-slate-900">{trip.orderNumber}</strong> · Hạn 24h:{' '}
                    <strong className="font-mono tabular-nums text-slate-900">
                      {formatDateTime(trip.orderValidUntil)}
                    </strong>
                  </span>
                  <button
                    type="button"
                    onClick={() => verifyPermitQrCode(trip.orderNumber || trip.tripNumber)}
                    className="min-h-[28px] px-2.5 py-0.5 rounded-md bg-emerald-700 hover:bg-emerald-800 text-white font-bold cursor-pointer"
                  >
                    Xác thực nhanh GP
                  </button>
                </div>
              )}

              {permitQrResult && !permitQrResult.isFullyValid && (
                <div className="rounded-lg border border-red-400 bg-red-50 px-2.5 py-2 text-[11px] text-red-950 flex items-start gap-2">
                  <XCircle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
                  <div className="leading-snug">
                    <span className="font-extrabold">GIẤY PHÉP KHÔNG HỢP LỆ — KHÔNG CHO XUẤT BẾN: </span>
                    <span>{permitQrResult.reasonDetail}</span>{' '}
                    <span className="font-semibold text-red-800">
                      (Chủ tàu phải làm lại thủ tục đề nghị cấp Giấy phép rời cảng.)
                    </span>
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* ============================================================== */}
          {/* MỤC (2): NGƯỜI TRÊN TÀU (ĐIỂM DANH / QUÉT CCCD)                */}
          {/* ============================================================== */}
          <section
            ref={peopleSectionRef}
            className={`rounded-xl border shadow-xs overflow-hidden transition-colors ${
              hasUnlistedOrCrewSwap
                ? 'border-amber-300 bg-white'
                : peopleCheckPassed
                ? 'border-emerald-300 bg-white'
                : 'border-indigo-200 bg-white'
            }`}
          >
            {/* Header Mục 2 kèm chỉ số quân số trực tiếp & nút thao tác nhanh */}
            <div
              className={`px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 ${
                hasUnlistedOrCrewSwap
                  ? 'bg-amber-100/80 border-amber-200'
                  : peopleCheckPassed
                  ? 'bg-emerald-100/75 border-emerald-200'
                  : 'bg-indigo-100/70 border-indigo-200'
              }`}
            >
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
                <div className="flex items-center gap-2 font-extrabold text-[#07244d]">
                  <span
                    className={`w-5 h-5 rounded-md text-white text-[11px] font-mono flex items-center justify-center shrink-0 ${
                      hasUnlistedOrCrewSwap
                        ? 'bg-amber-600'
                        : peopleCheckPassed
                        ? 'bg-emerald-600'
                        : 'bg-indigo-700'
                    }`}
                  >
                    2
                  </span>
                  <span>Người trên tàu</span>
                </div>

                {/* Bộ đếm quân số gọn gàng ngay trên tiêu đề — Tiết kiệm toàn bộ 1 hàng thẻ KPI */}
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-mono tabular-nums">
                  <span className="text-slate-600">
                    TV <strong className="text-slate-900">{onboardCrew}/{crewList.length}</strong>
                  </span>
                  <span className="text-slate-300" aria-hidden="true">·</span>
                  <span className="text-slate-600">
                    HK <strong className="text-slate-900">{onboardPax}/{paxList.length}</strong>
                  </span>
                  <span className="text-slate-300" aria-hidden="true">·</span>
                  <span className="text-slate-600">
                    Vắng <strong className={effectiveAbsentCount > 0 ? 'text-amber-700' : 'text-slate-900'}>{effectiveAbsentCount}</strong>
                  </span>
                  <span className="text-slate-300" aria-hidden="true">·</span>
                  <span
                    className={`font-extrabold ${
                      hasUnlistedOrCrewSwap
                        ? 'text-rose-700'
                        : totalOnboard > 0
                        ? 'text-emerald-700'
                        : 'text-sky-700'
                    }`}
                  >
                    Thực tế {totalOnboard}/{totalListed}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={handleMarkAllOnboard}
                  className="min-h-[28px] px-2.5 py-0.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 text-emerald-900 text-[11px] font-bold cursor-pointer whitespace-nowrap transition"
                >
                  Đủ tất cả ({totalListed})
                </button>
                <button
                  type="button"
                  onClick={() => setShowUnlistedForm((v) => !v)}
                  className="min-h-[28px] px-2.5 py-0.5 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-300 text-amber-900 text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap transition"
                >
                  <UserPlus className="w-3.5 h-3.5 shrink-0" />
                  <span>+ Ngoài DS</span>
                </button>
                <button
                  type="button"
                  onClick={() => setCrewChanged((v) => !v)}
                  className={`min-h-[28px] px-2.5 py-0.5 rounded-lg border text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap transition ${
                    crewChanged
                      ? 'bg-rose-600 text-white border-rose-700'
                      : 'bg-white text-slate-700 border-slate-300 hover:bg-rose-50 hover:text-rose-800'
                  }`}
                >
                  <RefreshCw className="w-3 h-3 shrink-0" />
                  <span>{crewChanged ? 'Đã báo đổi TV' : 'Đổi thuyền viên'}</span>
                </button>
              </div>
            </div>

            <div className="p-2.5 flex flex-col gap-2">
              {/* Hàng công cụ kép: Quét CCCD & Tìm nhanh trong danh sách nằm chung 1 hàng */}
              <div className="flex flex-wrap items-center gap-2">
                <form
                  onSubmit={handleCccdFormSubmit}
                  className="flex items-center gap-1.5 flex-[1.4_1_280px] min-w-[230px]"
                >
                  <input
                    type="text"
                    value={cccdInput}
                    onChange={(e) => setCccdInput(e.target.value)}
                    placeholder="Quét QR CCCD hoặc nhập số CCCD / Họ tên..."
                    className="flex-1 min-w-0 min-h-[36px] px-2.5 rounded-lg border border-slate-300 text-xs font-mono focus:border-[#0d62e8] focus:ring-2 focus:ring-[#0d62e8]/15 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void startCamera('CCCD_QR')}
                    className={`min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer border whitespace-nowrap shrink-0 transition ${
                      activeCameraMode === 'CCCD_QR'
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-sky-50 text-sky-900 border-sky-300 hover:bg-sky-100'
                    }`}
                  >
                    <Camera className="w-3.5 h-3.5 shrink-0" />
                    <span>Quét CCCD</span>
                  </button>
                  <button
                    type="submit"
                    className="min-h-[36px] px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-bold cursor-pointer whitespace-nowrap shrink-0 transition"
                  >
                    Đối chiếu
                  </button>
                </form>

                <div className="relative flex items-center flex-[1_1_200px] min-w-[180px]">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 pointer-events-none" />
                  <input
                    type="text"
                    value={paxSearch}
                    onChange={(e) => setPaxSearch(e.target.value)}
                    placeholder="Lọc nhanh tên, CCCD, chức danh..."
                    className="w-full min-h-[36px] pl-8 pr-2.5 rounded-lg border border-slate-300 bg-[#fafdff] focus:bg-white text-xs focus:border-[#0d62e8] focus:ring-2 focus:ring-[#0d62e8]/15 focus:outline-none"
                  />
                </div>
              </div>

              {scanFeedback && (
                <div
                  className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium leading-snug ${
                    scanFeedback.type === 'ok'
                      ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
                      : 'border-amber-300 bg-amber-50 text-amber-950'
                  }`}
                >
                  {scanFeedback.text}
                </div>
              )}

              {/* Ghi chú Đổi thuyền viên */}
              {crewChanged && (
                <div className="rounded-lg border border-rose-300 bg-rose-50 p-2.5 flex flex-col gap-1.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-extrabold text-rose-900 text-[11px]">
                      Ghi nhận ĐỔI THUYỀN VIÊN so với danh sách đã cấp phép
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setCrewChanged(false);
                        setCrewChangeNote('');
                      }}
                      className="text-rose-700 hover:underline font-semibold cursor-pointer text-[11px]"
                    >
                      Bỏ đánh dấu
                    </button>
                  </div>
                  <input
                    type="text"
                    value={crewChangeNote}
                    onChange={(e) => setCrewChangeNote(e.target.value)}
                    placeholder="Ghi rõ chức danh / tên thuyền viên thay đổi..."
                    className="w-full min-h-[36px] px-2.5 rounded-lg border border-rose-300 bg-white text-xs text-slate-900"
                  />
                </div>
              )}

              {/* Form thêm người ngoài danh sách */}
              {showUnlistedForm && (
                <div className="rounded-lg border border-amber-300 bg-amber-50 p-2.5 flex flex-col gap-2 text-xs">
                  <p className="font-bold text-amber-950 text-[11px]">
                    Ghi nhận người ngoài danh sách đã cấp phép
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    <input
                      type="text"
                      value={newUnlistedName}
                      onChange={(e) => setNewUnlistedName(e.target.value)}
                      placeholder="Họ và tên (*)"
                      className="flex-1 basis-[170px] min-w-[150px] min-h-[36px] px-2.5 rounded border border-amber-300 bg-white"
                    />
                    <input
                      type="text"
                      value={newUnlistedId}
                      onChange={(e) => setNewUnlistedId(e.target.value)}
                      placeholder="Số CCCD / Hộ chiếu (*)"
                      className="flex-1 basis-[160px] min-w-[145px] min-h-[36px] px-2.5 rounded border border-amber-300 bg-white font-mono"
                    />
                    <input
                      type="number"
                      value={newUnlistedYear}
                      onChange={(e) => setNewUnlistedYear(e.target.value)}
                      placeholder="Năm sinh"
                      className="flex-[0.5_1_95px] min-w-[90px] min-h-[36px] px-2.5 rounded border border-amber-300 bg-white font-mono"
                    />
                    <select
                      value={newUnlistedType}
                      onChange={(e) => setNewUnlistedType(e.target.value as 'PASSENGER' | 'CREW')}
                      className="flex-[1.1_1_175px] min-w-[165px] min-h-[36px] px-2.5 rounded border border-amber-300 bg-white"
                    >
                      <option value="PASSENGER">Hành khách ngoài danh sách</option>
                      <option value="CREW">Thuyền viên đổi / ngoài danh sách</option>
                    </select>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <input
                      type="text"
                      value={newUnlistedNote}
                      onChange={(e) => setNewUnlistedNote(e.target.value)}
                      placeholder="Ghi chú tại bến..."
                      className="flex-1 min-w-[180px] min-h-[34px] px-2.5 rounded border border-amber-300 bg-white"
                    />
                    <button
                      type="button"
                      onClick={() => setShowUnlistedForm(false)}
                      className="min-h-[34px] px-3 rounded border border-slate-300 bg-white text-slate-700 font-semibold cursor-pointer"
                    >
                      Hủy
                    </button>
                    <button
                      type="button"
                      onClick={handleAddUnlistedPerson}
                      className="min-h-[34px] px-3 rounded bg-amber-700 hover:bg-amber-800 text-white font-bold cursor-pointer"
                    >
                      Thêm
                    </button>
                  </div>
                </div>
              )}

              {unlistedPeople.length > 0 && (
                <div className="rounded-lg border border-rose-300 bg-rose-50 px-2.5 py-2 flex flex-col gap-1 text-[11px]">
                  <p className="font-extrabold text-rose-900">
                    Phát hiện {unlistedPeople.length} người ngoài danh sách khai báo:
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {unlistedPeople.map((u, idx) => (
                      <div
                        key={idx}
                        className="inline-flex items-center gap-2 bg-white px-2 py-1 rounded border border-rose-200"
                      >
                        <span>
                          <strong>{u.fullName}</strong> (<span className="font-mono">{u.idNumber}</span>) ·{' '}
                          {u.personType === 'CREW' ? 'TV' : 'HK'}
                        </span>
                        <button
                          type="button"
                          onClick={() => setUnlistedPeople((prev) => prev.filter((_, i) => i !== idx))}
                          className="text-rose-700 hover:underline font-bold cursor-pointer"
                        >
                          Xóa
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Thông báo hướng xử lý ngắn gọn khi có phát sinh hoặc vắng mặt */}
              {hasUnlistedOrCrewSwap ? (
                <div className="rounded-lg border border-amber-400 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-950 leading-snug flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                  <span>
                    <strong>Có người ngoài danh sách hoặc đổi thuyền viên — Không cho xuất bến!</strong> Bấm{' '}
                    <strong>“Trả Chủ tàu điều chỉnh”</strong> (Chủ tàu → BQL Cảng → Sở cấp lại GP → Biên phòng kiểm soát lại).
                  </span>
                </div>
              ) : totalOnboard > 0 && effectiveAbsentCount > 0 ? (
                <div className="rounded-lg border border-sky-300 bg-sky-50 px-2.5 py-1.5 text-[11px] text-sky-950 flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-sky-700 shrink-0" />
                  <span>
                    Có <strong className="font-mono">{effectiveAbsentCount}</strong> người vắng — Ghi nhận thực tế{' '}
                    <strong className="font-mono">{totalOnboard}</strong> người ({onboardCrew} TV, {onboardPax} HK) và{' '}
                    <strong>vẫn cho xuất bến</strong>.
                  </span>
                </div>
              ) : totalOnboard === 0 && totalListed > 0 ? (
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600">
                  Tích <strong>Có mặt</strong> / <strong>Vắng</strong> từng người, quét CCCD hoặc bấm <strong>Đủ tất cả</strong> để ghi nhận quân số thực tế.
                </div>
              ) : null}

              {/* Danh sách điểm danh Flexbox linh hoạt — Hiển thị đủ họ tên & CCCD/CC không bị che */}
              <div className="max-h-[230px] sm:max-h-[260px] lg:max-h-[285px] overflow-y-auto bp-modal-scroll rounded-lg border border-slate-200 bg-slate-50/70 p-1.5">
                {filteredChecklist.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {filteredChecklist.map((item, idx) => (
                      <div
                        key={item.personId}
                        className={`flex-1 basis-full xl:basis-[calc(50%-0.375rem)] min-w-0 px-2.5 py-2 rounded-lg border flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 text-xs transition-colors ${
                          item.isOnboard
                            ? 'bg-emerald-50/75 border-emerald-200'
                            : item.absent
                            ? 'bg-amber-50/75 border-amber-200'
                            : 'bg-white border-slate-200'
                        }`}
                      >
                        <div className="flex-1 basis-[210px] min-w-[180px]">
                          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 leading-snug">
                            <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                              {idx + 1}.
                            </span>
                            <span className="font-bold text-slate-900 break-words">
                              {item.fullName}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 leading-none ${
                                item.personType === 'CREW'
                                  ? 'bg-indigo-100 text-indigo-800'
                                  : 'bg-slate-100 text-slate-700'
                              }`}
                            >
                              {item.personType === 'CREW' ? item.positionTitle || 'TV' : 'HK'}
                            </span>
                            {item.scanMethod === 'QR_CCCD' && (
                              <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold shrink-0 leading-none">
                                QR
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] font-mono text-slate-600 leading-snug">
                            <span>
                              {item.personType === 'CREW' ? 'CC:' : 'CCCD:'}{' '}
                              <strong className="text-slate-900 break-all">{item.idNumber || '---'}</strong>
                            </span>
                            {item.birthYear ? (
                              <span className="text-slate-500">· {item.birthYear}</span>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex items-center justify-end gap-1 shrink-0 ml-auto">
                          <button
                            type="button"
                            onClick={() => setItemState(item.personId, item.isOnboard ? 'RESET' : 'ONBOARD')}
                            className={`min-h-[30px] px-2 py-0.5 rounded-md text-[11px] font-bold border cursor-pointer whitespace-nowrap transition ${
                              item.isOnboard
                                ? 'bg-emerald-700 text-white border-emerald-700'
                                : 'bg-white text-slate-700 border-slate-300 hover:bg-emerald-50'
                            }`}
                          >
                            {item.isOnboard ? '✓ Có mặt' : 'Có mặt'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setItemState(item.personId, item.absent ? 'RESET' : 'ABSENT')}
                            className={`min-h-[30px] px-2 py-0.5 rounded-md text-[11px] font-bold border cursor-pointer whitespace-nowrap transition ${
                              item.absent
                                ? 'bg-amber-600 text-white border-amber-600'
                                : 'bg-white text-slate-700 border-slate-300 hover:bg-amber-50'
                            }`}
                          >
                            Vắng
                          </button>
                          {item.personType === 'CREW' && (
                            <button
                              type="button"
                              onClick={() => handleFlagCrewSwap(item)}
                              title="Đánh dấu thuyền viên này bị đổi người -> Trả Chủ tàu điều chỉnh"
                              className="min-h-[30px] px-1.5 py-0.5 rounded-md text-[11px] font-bold border border-rose-200 bg-rose-50 text-rose-800 hover:bg-rose-100 cursor-pointer whitespace-nowrap transition"
                            >
                              Đổi TV
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="py-4 text-center text-xs text-slate-500">
                    Không có dữ liệu người trong danh sách hoặc không khớp từ khóa.
                  </p>
                )}
              </div>
            </div>
          </section>

          {/* ============================================================== */}
          {/* MỤC (3): BẤT THƯỜNG (TẠM GIỮ -> QR TỰ CHUYỂN TẠM ĐÌNH CHỈ)     */}
          {/* ============================================================== */}
          <section
            ref={anomalySectionRef}
            className={`rounded-xl border shadow-xs overflow-hidden transition-colors ${
              hasAnomaly ? 'border-red-400 bg-red-50/40' : 'border-teal-200 bg-white'
            }`}
          >
            <div
              className={`px-2.5 sm:px-3 py-2 flex flex-col gap-1 ${
                hasAnomaly
                  ? 'bg-red-100/85 border-b border-red-200'
                  : 'bg-teal-100/70'
              }`}
            >
              <div className="flex items-center justify-between gap-2 min-w-0">
                <label className="flex items-center gap-2 cursor-pointer font-extrabold text-[#07244d] min-w-0 flex-1">
                  <span
                    className={`w-5 h-5 rounded-md text-white text-[11px] font-mono flex items-center justify-center shrink-0 ${
                      hasAnomaly ? 'bg-red-600' : 'bg-teal-700'
                    }`}
                  >
                    3
                  </span>
                  <input
                    type="checkbox"
                    checked={hasAnomaly}
                    onChange={(e) => setHasAnomaly(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 text-red-700 shrink-0 cursor-pointer"
                  />
                  <span className="flex items-center gap-1.5 min-w-0 leading-snug">
                    <ShieldAlert className={`w-4 h-4 shrink-0 ${hasAnomaly ? 'text-red-700' : 'text-teal-700'}`} />
                    <span className="truncate">Kiểm tra bất thường</span>
                    <span className="hidden md:inline font-medium text-slate-600 truncate">
                      (buôn lậu, hàng cấm, đối tượng truy nã, giấy tờ giả, vi phạm ANTT)
                    </span>
                  </span>
                </label>

                <span
                  className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold border whitespace-nowrap shrink-0 ${
                    hasAnomaly
                      ? 'bg-red-100 text-red-800 border-red-300'
                      : 'bg-emerald-100/80 text-emerald-800 border-emerald-300'
                  }`}
                >
                  {hasAnomaly ? 'Phát hiện' : '✓ Không phát hiện'}
                </span>
              </div>

              <p className="md:hidden pl-7 text-[11px] font-medium text-slate-600 leading-snug">
                Buôn lậu, hàng cấm, đối tượng truy nã, giấy tờ giả, vi phạm ANTT
              </p>
            </div>

            {hasAnomaly && (
              <div className="p-2.5 flex flex-col gap-2.5 text-xs">
                <div className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-950 leading-snug">
                  Khi bấm <strong>Tạm giữ</strong>, Giấy phép tự chuyển sang <strong>“Tạm đình chỉ”</strong> khi quét QR. Nếu không gỡ được, Chuyên viên Sở Xây dựng sẽ <strong>thu hồi Giấy phép</strong>.
                </div>

                {/* 5 loại bất thường chính — Flex-box co giãn linh hoạt trên mobile */}
                <div className="flex flex-col gap-1.5">
                  <span className="font-semibold text-slate-700 text-[11px]">Chọn nhanh loại bất thường:</span>
                  <div className="flex flex-wrap items-stretch gap-1.5">
                    {CORE_ANOMALY_CHIPS.map((chip) => {
                      const active = anomalyCategory === chip.value;
                      return (
                        <button
                          key={chip.value}
                          type="button"
                          onClick={() => setAnomalyCategory(chip.value)}
                          className={`flex-auto sm:flex-none min-h-[32px] px-2.5 py-1 rounded-lg border text-[11px] font-bold text-center cursor-pointer transition ${
                            active
                              ? 'bg-red-700 text-white border-red-700 shadow-xs'
                              : 'bg-white text-slate-700 border-slate-300 hover:bg-red-50 hover:text-red-800'
                          }`}
                        >
                          {chip.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row sm:flex-wrap gap-2">
                  <div className="flex-1 min-w-0 sm:basis-[210px] flex flex-col gap-1">
                    <label className="font-semibold text-slate-700 text-[11px]">
                      Nhóm lý do chi tiết
                    </label>
                    <select
                      value={anomalyCategory}
                      onChange={(e) => setAnomalyCategory(e.target.value as BpStopReasonCode)}
                      className="w-full min-h-[36px] px-2.5 rounded-lg border border-slate-300 bg-white text-xs"
                    >
                      {BP_STOP_REASON_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex-1 min-w-0 sm:basis-[200px] flex flex-col gap-1">
                    <label className="font-semibold text-slate-700 text-[11px]">
                      Số biên bản hiện trường (nếu có)
                    </label>
                    <input
                      type="text"
                      value={soBienBanNgoai}
                      onChange={(e) => setSoBienBanNgoai(e.target.value)}
                      placeholder="VD: BB-BP-042/2026"
                      className="w-full min-h-[36px] px-2.5 rounded-lg border border-slate-300 bg-white font-mono text-xs"
                    />
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <label className="font-semibold text-slate-700 text-[11px]">
                    Mô tả chi tiết bất thường (*)
                  </label>
                  <textarea
                    rows={2}
                    value={anomalyDescription}
                    onChange={(e) => setAnomalyDescription(e.target.value)}
                    placeholder="Ghi rõ hàng hóa nghi buôn lậu/hàng cấm, đối tượng truy nã, giấy tờ giả hoặc hành vi vi phạm ANTT..."
                    className="w-full p-2 rounded-lg border border-slate-300 bg-white text-xs"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {anomalyPhotos.map((src, idx) => (
                    <div
                      key={idx}
                      className="relative w-14 h-14 rounded border border-slate-300 overflow-hidden shrink-0"
                    >
                      <img src={src} alt={`Ảnh ${idx + 1}`} className="w-full h-full object-cover" />
                      <button
                        type="button"
                        onClick={() => setAnomalyPhotos((prev) => prev.filter((_, i) => i !== idx))}
                        className="absolute top-0.5 right-0.5 w-4.5 h-4.5 rounded-full bg-slate-900/80 text-white flex items-center justify-center cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                  {anomalyPhotos.length < 3 && (
                    <label className="flex-1 sm:flex-none min-h-[36px] px-3 py-1.5 rounded-lg border border-dashed border-slate-400 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-700 cursor-pointer flex items-center justify-center gap-1.5">
                      <Camera className="w-3.5 h-3.5 shrink-0" />
                      <span>Đính kèm ảnh hiện trường (tối đa 3)</span>
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        multiple
                        className="hidden"
                        onChange={handlePhotoUpload}
                      />
                    </label>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>

        {/* Footer Actions — Luôn giữ 3 nút Đóng · Tạm giữ · Cho xuất bến trên cùng 1 dòng */}
        <div className="px-2.5 sm:px-4 py-2 sm:py-2.5 border-t border-slate-200 bg-slate-50 flex flex-col gap-1.5 shrink-0">
          {hasUnlistedOrCrewSwap && (
            <button
              type="button"
              disabled={submitting || !shiftValidation.allowed}
              onClick={() => executeDecision('TRA_CHU_TAU_R12')}
              className="w-full sm:w-auto sm:self-end min-h-[36px] px-3.5 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-xs font-bold cursor-pointer whitespace-nowrap"
            >
              Trả Chủ tàu điều chỉnh
            </button>
          )}

          <div className="flex flex-nowrap items-center gap-1.5 sm:gap-2 w-full">
            <button
              type="button"
              onClick={() => {
                void stopCamera();
                onClose();
              }}
              className="min-h-[38px] px-2.5 sm:px-4 py-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-xs font-semibold text-slate-700 cursor-pointer whitespace-nowrap shrink-0"
            >
              Đóng
            </button>

            <button
              type="button"
              disabled={submitting || !shiftValidation.allowed}
              title="Tạm giữ — QR Giấy phép tự chuyển sang Tạm đình chỉ"
              onClick={() => {
                if (!hasAnomaly) {
                  setHasAnomaly(true);
                  setError(
                    'Vui lòng chọn loại bất thường và nhập mô tả chi tiết rồi bấm lại "Tạm giữ".'
                  );
                  window.setTimeout(() => {
                    anomalySectionRef.current?.scrollIntoView({
                      behavior: 'smooth',
                      block: 'center',
                    });
                  }, 60);
                  return;
                }
                executeDecision('TAM_GIU_BIEN_PHONG');
              }}
              className="sm:ml-auto flex-1 sm:flex-none min-w-0 min-h-[38px] px-2.5 sm:px-4 py-1.5 rounded-xl bg-red-700 hover:bg-red-800 disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center gap-1 sm:gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <ShieldAlert className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
              <span className="truncate">Tạm giữ</span>
            </button>

            <button
              type="button"
              disabled={submitting || !shiftValidation.allowed || !allThreePassed}
              onClick={() => executeDecision('CHO_XUAT_BEN')}
              title={
                !allThreePassed
                  ? 'Cần đạt đủ cả 3 nội dung: 1. Quét QR Giấy phép hợp lệ · 2. Điểm danh người trên tàu (không người ngoài DS/đổi TV) · 3. Không có bất thường'
                  : 'Ghi nhận giờ xuất bến và số người thực tế phục vụ tìm kiếm cứu nạn'
              }
              className="flex-[1.35] sm:flex-none min-w-0 min-h-[38px] px-2.5 sm:px-4 py-1.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-xs font-extrabold flex items-center justify-center gap-1 sm:gap-1.5 cursor-pointer shadow-sm whitespace-nowrap"
            >
              <ShieldCheck className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
              <span className="truncate">{submitting ? 'Đang xử lý...' : 'Cho xuất bến'}</span>
            </button>
          </div>
        </div>
      </div>

      <BpPermitViewerModal
        isOpen={showPermitModal}
        onClose={() => setShowPermitModal(false)}
        trip={trip}
      />
    </div>
  );
};
