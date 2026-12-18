/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  UserAccount,
  Vessel,
  CrewMember,
  Passenger,
  TripRecord,
  RuleEvaluationResult,
  UploadedDocument,
  AiDocumentVerification,
  normalizeStatus,
} from '../types';
import { repository } from '../services/repository';
import { firestoreSyncService } from '../services/firestoreSyncService';
import {
  fileStorageService,
  FILE_NOT_FOUND_ON_SERVER_MESSAGE,
} from '../services/fileStorageService';
import { dossierArchiveService } from '../services/dossierArchiveService';
import { dispatchNewDossierEmailNotification } from '../services/emailNotificationService';
import {
  evaluateAllCrewCertificates,
  buildReusableCrewDocuments as buildReusableCrewDocEntries,
  syncTripCrewAndCertificatesToSystem,
  getTodayIsoDate,
  doesDocMatchCrewMember,
  isDocMissingOnServer,
  isDocServerUploadFailed,
  TripCrewMemberInput,
} from '../services/crewCertSyncService';
import { RulesEngine } from '../services/rulesEngine';
import { GeminiService } from '../services/geminiService';
import { OfficialFormsModal, OfficialFormTab } from '../components/OfficialFormsModal';
import { DocumentPreviewModal } from '../components/DocumentPreviewModal';
import { SearchableCrewSelect } from '../components/SearchableCrewSelect';
import {
  formatDate,
  formatTime,
  formatDateTime,
  numberToVietnameseWords,
  maskIdNumber,
  maskPhone,
  getRejectedOriginLabel,
  getReturnScopeLabel,
} from '../utils/formatters';
import {
  downloadPassengerExcelTemplate,
  parsePassengerExcelBuffer,
  parseBirthValue,
} from '../utils/passengerExcel';
import {
  compareCrewCertificateName,
  normalizeVietnameseText,
} from '../utils/certificateNameMatch';
import {
  FileText,
  Ship,
  Users,
  UserCheck,
  Package,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  Save,
  Send,
  Sparkles,
  MessageSquare,
  Upload,
  Download,
  Plus,
  Trash2,
  Copy,
  ChevronRight,
  ChevronLeft,
  Clock,
  ShieldCheck,
  Eye,
  EyeOff,
  Info,
  LifeBuoy,
  RotateCcw,
  Paperclip,
  Camera,
  Check,
  Receipt,
  FileCheck,
  ShieldAlert,
  Loader2,
  Image as ImageIcon,
  X,
} from 'lucide-react';
import { getUserAccessibleVesselIds } from '../utils/userPermissions';

const CAPTAIN_PREVIEW_TABS: OfficialFormTab[] = ['GENERAL', 'CREW', 'PASSENGER'];

interface CreateTripPageProps {
  currentUser: UserAccount;
  onNavigate: (page: string, tripId?: string) => void;
  tripToEditId?: string;
}

export const CreateTripPage: React.FC<CreateTripPageProps> = ({
  currentUser,
  onNavigate,
  tripToEditId,
}) => {
  const [vessels, setVessels] = useState<Vessel[]>(() => repository.getVessels());
  const [crewCatalog, setCrewCatalog] = useState<CrewMember[]>(() => repository.getCrew());
  const [existingTrips, setExistingTrips] = useState<TripRecord[]>(() => repository.getTrips());
  const [routes, setRoutes] = useState(() => repository.getRoutes());
  const [ports, setPorts] = useState(() => repository.getPorts());
  const weather = repository.getWeather();
  const rulesConfig = repository.getRulesConfig();
  const adminConfig = repository.getAdminConfig();
  const todayIso = getTodayIsoDate();

  useEffect(() => {
    const unsubscribe = repository.subscribe(() => {
      setVessels(repository.getVessels());
      setCrewCatalog(repository.getCrew());
      setExistingTrips(repository.getTrips());
      setRoutes(repository.getRoutes());
      setPorts(repository.getPorts());
    });
    return unsubscribe;
  }, []);

  // Giữ cố định ID và Mã hồ sơ trong suốt vòng đời tạo mới (bước 1 -> 6) để tránh tạo 5-6 bản nháp trùng lặp gây đầy LocalStorage
  const stableNewTripIdRef = useRef<string>(
    `TRIP-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`
  );
  const stableNewTripNumberRef = useRef<string>('');
  if (!stableNewTripNumberRef.current) {
    const currentYear = new Date().getFullYear();
    const prefix = `HS-${currentYear}-`;
    let maxSeq = 0;
    for (const t of existingTrips) {
      const m = typeof t.tripNumber === 'string' ? t.tripNumber.match(/^HS-\d{4}-(\d+)/) : null;
      if (m) {
        const seq = Number(m[1]);
        if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
      }
    }
    const nextSeq = Math.max(maxSeq, existingTrips.length) + 1;
    stableNewTripNumberRef.current = `${prefix}${String(nextSeq).padStart(4, '0')}`;
  }

  // Kiểm tra nếu đang sửa hồ sơ bị trả lại hoặc bản nháp
  const existingTrip = tripToEditId ? repository.getTripById(tripToEditId) : undefined;
  const canonicalExistingStatus = existingTrip ? normalizeStatus(existingTrip.status) : undefined;
  const isRejected = canonicalExistingStatus === 'TRA_CHU_TAU';
  const canWithdrawExisting = Boolean(
    existingTrip && repository.canWithdrawTripDossier(existingTrip, currentUser)
  );

  // Xác định danh sách tàu thuộc quyền phụ trách của thuyền trưởng / chủ tàu
  const accessibleVesselIds = useMemo(() => {
    return getUserAccessibleVesselIds(currentUser, vessels, crewCatalog);
  }, [currentUser, vessels, crewCatalog]);

  const selectableVessels = useMemo(() => {
    const activePool = vessels.filter(
      (v) => v.isActive !== false || v.id === existingTrip?.vesselId
    );
    if (currentUser.role === 'CAPTAIN') {
      return activePool.filter((v) => accessibleVesselIds.includes(v.id));
    }
    return activePool;
  }, [currentUser.role, vessels, accessibleVesselIds, existingTrip?.vesselId]);

  // Tiến trình 6 bước (Theo yêu cầu: Bước 1: Thông tin chung, Bước 5: Giấy tờ đính kèm, Bước 6: Nộp hồ sơ)
  const [currentStep, setCurrentStep] = useState<number>(1);
  const [toastBanner, setToastBanner] = useState<{
    type: 'success' | 'error' | 'warning' | 'info';
    message: string;
  } | null>(null);
  const [pendingCopyTrip, setPendingCopyTrip] = useState<TripRecord | null>(null);
  const [showWithdrawModal, setShowWithdrawModal] = useState<boolean>(false);
  const [withdrawReason, setWithdrawReason] = useState<string>('');
  const [showDeleteDraftModal, setShowDeleteDraftModal] = useState<boolean>(false);
  const canDeleteExistingDraft = Boolean(
    existingTrip &&
      canonicalExistingStatus === 'NHAP' &&
      repository.canDeleteDraftTrip(existingTrip, currentUser)
  );

  const showToast = (type: 'success' | 'error' | 'warning' | 'info', message: string) => {
    setToastBanner({ type, message });
    setTimeout(() => {
      setToastBanner((prev) => (prev?.message === message ? null : prev));
    }, 6000);
  };

  // ==========================================
  // BƯỚC 1: THÔNG TIN CHUNG (BẢN KHAI CHUNG)
  // ==========================================
  const [movementType, setMovementType] = useState<'DEPARTURE' | 'ARRIVAL'>(
    existingTrip?.movementType || 'DEPARTURE'
  );
  const [selectedVesselId, setSelectedVesselId] = useState<string>(() => {
    if (existingTrip?.vesselId) return existingTrip.vesselId;
    if (currentUser.role === 'CAPTAIN' && selectableVessels.length > 0) {
      return selectableVessels[0].id;
    }
    return selectableVessels[0]?.id || vessels[0]?.id || '';
  });

  useEffect(() => {
    if (
      selectableVessels.length > 0 &&
      !selectableVessels.some((v) => v.id === selectedVesselId)
    ) {
      setSelectedVesselId(selectableVessels[0].id);
    }
  }, [selectableVessels, selectedVesselId]);
  const [imoNumber, setImoNumber] = useState<string>(existingTrip?.imoNumber || '');
  const [showImoInput, setShowImoInput] = useState<boolean>(!!existingTrip?.imoNumber);
  const [tripSeqOfDay, setTripSeqOfDay] = useState<number>(existingTrip?.tripSeqOfDay || 1);
  const initialRoute =
    routes.find((r) => r.id === existingTrip?.routeId) || routes[0];
  const [selectedRouteId, setSelectedRouteId] = useState<string>(
    existingTrip?.routeId || initialRoute?.id || 'ROUTE-01'
  );
  const [departurePortId, setDeparturePortId] = useState<string>(
    existingTrip?.departurePortId || initialRoute?.fromPortId || ports[0]?.id || 'PORT-01'
  );
  const [arrivalPortId, setArrivalPortId] = useState<string>(
    existingTrip?.arrivalPortId || initialRoute?.toPortId || ports[1]?.id || 'PORT-02'
  );

  useEffect(() => {
    if (routes.length === 0) return;
    const matched = routes.find((r) => r.id === selectedRouteId);
    if (!matched) {
      const fallback = routes[0];
      setSelectedRouteId(fallback.id);
      setDeparturePortId(fallback.fromPortId);
      setArrivalPortId(fallback.toPortId);
    } else if (!existingTrip) {
      if (departurePortId !== matched.fromPortId) setDeparturePortId(matched.fromPortId);
      if (arrivalPortId !== matched.toPortId) setArrivalPortId(matched.toPortId);
    }
  }, [routes, selectedRouteId, existingTrip, departurePortId, arrivalPortId]);

  // Ngày & Giờ phút rời bến (Bộ chọn chuẩn, không nhập tự do)
  // Ràng buộc: Không được nhỏ hơn thời gian hiện tại + 30 phút (Mặc định chọn Hiện tại + 45 phút)
  const initialDep = useMemo(() => {
    if (existingTrip?.scheduledDepartureTime) {
      return {
        date: existingTrip.scheduledDepartureTime.slice(0, 10),
        hour: existingTrip.scheduledDepartureTime.slice(11, 13),
        minute: existingTrip.scheduledDepartureTime.slice(14, 16),
      };
    }
    const target = new Date(Date.now() + 45 * 60 * 1000);
    const m = Math.ceil(target.getMinutes() / 5) * 5;
    if (m >= 60) {
      target.setHours(target.getHours() + 1);
      target.setMinutes(m - 60);
    } else {
      target.setMinutes(m);
    }
    const year = target.getFullYear();
    const month = String(target.getMonth() + 1).padStart(2, '0');
    const day = String(target.getDate()).padStart(2, '0');
    const hour = String(target.getHours()).padStart(2, '0');
    const minute = String(target.getMinutes()).padStart(2, '0');
    return {
      date: `${year}-${month}-${day}`,
      hour,
      minute,
    };
  }, [existingTrip]);

  const [departureDate, setDepartureDate] = useState<string>(initialDep.date);
  const [departureHour, setDepartureHour] = useState<string>(initialDep.hour);
  const [departureMinute, setDepartureMinute] = useState<string>(initialDep.minute);

  // Kiểm tra ràng buộc: Thời gian rời bến không được nhỏ hơn thời gian hiện tại + 30 phút
  const departureValidation = useMemo(() => {
    const chosenTimestamp = new Date(`${departureDate}T${departureHour}:${departureMinute}`).getTime();
    const minAllowedTimestamp = Date.now() + 30 * 60 * 1000;
    const isTooSoon = isNaN(chosenTimestamp) || chosenTimestamp < minAllowedTimestamp;

    const minTimeObj = new Date(minAllowedTimestamp);
    const minHours = String(minTimeObj.getHours()).padStart(2, '0');
    const minMinutes = String(minTimeObj.getMinutes()).padStart(2, '0');
    const minDay = String(minTimeObj.getDate()).padStart(2, '0');
    const minMonth = String(minTimeObj.getMonth() + 1).padStart(2, '0');
    const minYear = minTimeObj.getFullYear();
    const minTimeString = `${minHours}:${minMinutes} ngày ${minDay}/${minMonth}/${minYear}`;

    return {
      isTooSoon,
      minTimeString,
    };
  }, [departureDate, departureHour, departureMinute]);

  const handleSetQuickValidTime = () => {
    const target = new Date(Date.now() + 45 * 60 * 1000);
    const m = Math.ceil(target.getMinutes() / 5) * 5;
    if (m >= 60) {
      target.setHours(target.getHours() + 1);
      target.setMinutes(m - 60);
    } else {
      target.setMinutes(m);
    }
    const year = target.getFullYear();
    const month = String(target.getMonth() + 1).padStart(2, '0');
    const day = String(target.getDate()).padStart(2, '0');
    const hour = String(target.getHours()).padStart(2, '0');
    const minute = String(target.getMinutes()).padStart(2, '0');

    setDepartureDate(`${year}-${month}-${day}`);
    setDepartureHour(hour);
    setDepartureMinute(minute);
  };

  // Người khai / Nhân viên khai thay
  const isCaptain = currentUser.role === 'CAPTAIN';
  const isPortStaff = currentUser.role === 'PORT_STAFF';
  const [declaredByStaff, setDeclaredByStaff] = useState<boolean>(
    existingTrip?.isDeclaredByPortStaff ?? isPortStaff
  );
  const [declarantName, setDeclarantName] = useState<string>(
    existingTrip?.actualDeclarantName || currentUser.fullName
  );
  const [declarantPhone, setDeclarantPhone] = useState<string>(
    existingTrip?.declarantPhone || currentUser.phone || ''
  );
  const [staffReason, setStaffReason] = useState<string>(
    existingTrip?.staffDeclarationReason || ''
  );
  const [berthLocation, setBerthLocation] = useState<string>(
    existingTrip?.berthLocation || ''
  );

  // Thông số mớn nước (tự điền từ tàu, cho sửa)
  const [draftForward, setDraftForward] = useState<number>(existingTrip?.draftForward ?? 0.6);
  const [draftAft, setDraftAft] = useState<number>(existingTrip?.draftAft ?? 0.9);

  // ==========================================
  // BƯỚC 2: THUYỀN VIÊN (DANH SÁCH THUYỀN VIÊN)
  // ==========================================
  // Xác định thông tin chứng chỉ chuyên môn của thuyền trưởng tương ứng với tài khoản đang đăng nhập
  const userCaptainCrew = useMemo(() => {
    // 1. Tìm theo tên trùng với currentUser.fullName
    const byName = crewCatalog.find(
      (c) => c.position === 'CAPTAIN' && c.fullName.toLowerCase().trim() === currentUser.fullName.toLowerCase().trim()
    );
    if (byName) return byName;

    // 2. Tìm theo tàu phụ trách của thuyền trưởng
    if (currentUser.role === 'CAPTAIN' && accessibleVesselIds.length > 0) {
      const byVessel = crewCatalog.find(
        (c) => c.position === 'CAPTAIN' && c.assignedVesselId && accessibleVesselIds.includes(c.assignedVesselId)
      );
      if (byVessel) return byVessel;
    }

    // 3. Fallback thuyền trưởng đầu tiên trong danh mục
    return crewCatalog.find((c) => c.position === 'CAPTAIN') || crewCatalog[0];
  }, [crewCatalog, currentUser, accessibleVesselIds]);

  const [selectedCaptainId, setSelectedCaptainId] = useState<string>(() => {
    if (existingTrip?.captainId) return existingTrip.captainId;
    const byVessel = crewCatalog.find(
      (c) => c.position === 'CAPTAIN' && c.assignedVesselId === selectedVesselId
    );
    if (byVessel) return byVessel.id;
    if (currentUser.role === 'CAPTAIN' && userCaptainCrew) {
      return userCaptainCrew.id;
    }
    return crewCatalog.find((c) => c.position === 'CAPTAIN')?.id || '';
  });

  const [crewMembers, setCrewMembers] = useState<
    {
      crewId: string;
      fullName: string;
      positionTitle: string;
      certNumber: string;
      certExpireDate: string;
      nationality: string;
      birthDate: string;
      birthPlace: string;
      passportNumber: string;
      isTemporary?: boolean;
    }[]
  >(() => {
    if (existingTrip?.crewMembers && existingTrip.crewMembers.length > 0) {
      return existingTrip.crewMembers.map((c) => ({
        crewId: c.crewId,
        fullName: c.fullName,
        positionTitle: c.positionTitle,
        certNumber: c.certNumber,
        certExpireDate: c.certExpireDate,
        nationality: c.nationality || 'Việt Nam',
        birthDate: c.birthDate || '1982',
        birthPlace: c.birthPlace || 'Quảng Ngãi',
        passportNumber: c.passportNumber || '',
        isTemporary: c.isTemporary,
      }));
    }
    // Mặc định nạp từ danh mục thuyền viên (nếu có) theo đúng chức danh và tàu đang chọn
    const vesselCapt = crewCatalog.find(
      (c) => c.position === 'CAPTAIN' && c.assignedVesselId === selectedVesselId
    );
    const capt =
      vesselCapt ||
      (currentUser.role === 'CAPTAIN' && userCaptainCrew ? userCaptainCrew : undefined) ||
      crewCatalog.find((c) => c.position === 'CAPTAIN');
    const eng = crewCatalog.find(
      (c) => c.position === 'CHIEF_ENGINEER' && (!c.assignedVesselId || c.assignedVesselId === selectedVesselId)
    );
    const deck = crewCatalog.find(
      (c) => c.position === 'DECKHAND' && (!c.assignedVesselId || c.assignedVesselId === selectedVesselId)
    );

    const initialCrew: {
      crewId: string;
      fullName: string;
      positionTitle: string;
      certNumber: string;
      certExpireDate: string;
      nationality: string;
      birthDate: string;
      birthPlace: string;
      passportNumber: string;
      isTemporary?: boolean;
    }[] = [];

    if (capt) {
      initialCrew.push({
        crewId: capt.id,
        fullName: capt.fullName,
        positionTitle: 'Thuyền trưởng',
        certNumber: capt.certNumber,
        certExpireDate: capt.certExpireDate,
        nationality: 'Việt Nam',
        birthDate: capt.birthDate || '1980',
        birthPlace: capt.birthPlace || 'Lý Sơn, Quảng Ngãi',
        passportNumber: capt.citizenId,
      });
    } else if (currentUser.role === 'CAPTAIN') {
      initialCrew.push({
        crewId: `CAPTAIN-${currentUser.id}`,
        fullName: currentUser.fullName,
        positionTitle: 'Thuyền trưởng',
        certNumber: '',
        certExpireDate: '',
        nationality: 'Việt Nam',
        birthDate: '',
        birthPlace: 'Lý Sơn, Quảng Ngãi',
        passportNumber: '',
        isTemporary: true,
      });
    }
    if (eng) {
      initialCrew.push({
        crewId: eng.id,
        fullName: eng.fullName,
        positionTitle: 'Máy trưởng',
        certNumber: eng.certNumber,
        certExpireDate: eng.certExpireDate,
        nationality: 'Việt Nam',
        birthDate: eng.birthDate || '1985',
        birthPlace: eng.birthPlace || 'Lý Sơn, Quảng Ngãi',
        passportNumber: eng.citizenId,
      });
    }
    if (deck) {
      initialCrew.push({
        crewId: deck.id,
        fullName: deck.fullName,
        positionTitle: 'Thủy thủ',
        certNumber: deck.certNumber,
        certExpireDate: deck.certExpireDate,
        nationality: 'Việt Nam',
        birthDate: deck.birthDate || '1990',
        birthPlace: deck.birthPlace || 'Quảng Ngãi',
        passportNumber: deck.citizenId,
      });
    }
    return initialCrew;
  });

  // ==========================================
  // BƯỚC 3: HÀNH KHÁCH (DANH SÁCH HÀNH KHÁCH)
  // ==========================================
  const [passengers, setPassengers] = useState<Passenger[]>(() => {
    if (existingTrip?.passengers && existingTrip.passengers.length > 0) {
      return existingTrip.passengers;
    }
    return [];
  });
  const [showFullIdInList, setShowFullIdInList] = useState<boolean>(false);

  // Form thêm khách lẻ
  const [newPaxName, setNewPaxName] = useState<string>('');
  const [newPaxBirthDate, setNewPaxBirthDate] = useState<string>('');
  const [newPaxGender, setNewPaxGender] = useState<'NAM' | 'NU' | 'KHAC'>('NAM');
  const [newPaxPhone, setNewPaxPhone] = useState<string>('');
  const [newPaxIdNumber, setNewPaxIdNumber] = useState<string>('');
  const [newPaxIsForeigner, setNewPaxIsForeigner] = useState<boolean>(false);
  const [newPaxNationality, setNewPaxNationality] = useState<string>('');
  const [newPaxAddress, setNewPaxAddress] = useState<string>('');
  const [newPaxNotes, setNewPaxNotes] = useState<string>('');
  const [showAddPaxForm, setShowAddPaxForm] = useState<boolean>(false);
  const [paxFormError, setPaxFormError] = useState<string>('');
  const [sessionAddedPax, setSessionAddedPax] = useState<Passenger[]>([]);
  const newPaxNameInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ==========================================
  // BƯỚC 4: HÀNG HÓA VÀ GHI CHÚ
  // ==========================================
  const [cargoTons, setCargoTons] = useState<number>(existingTrip?.cargoTons ?? 0);
  const [cargoDescription, setCargoDescription] = useState<string>(
    existingTrip?.cargoDescription || ''
  );
  const [hasTransitCargo, setHasTransitCargo] = useState<boolean>(existingTrip?.hasTransitCargo || false);
  const [transitCargoDescription, setTransitCargoDescription] = useState<string>(
    existingTrip?.transitCargoDescription || ''
  );
  const lifeJacketsManuallyEditedRef = useRef<boolean>(
    isCaptain ? false : Boolean(existingTrip && existingTrip.actualLifeJacketsReported !== undefined)
  );
  const [actualLifeJackets, setActualLifeJackets] = useState<number>(() => {
    const initVessel = vessels.find((v) => v.id === selectedVesselId) || vessels[0];
    if (isCaptain) {
      return (Number(initVessel?.maxPassengers) || 0) + 3;
    }
    if (existingTrip?.actualLifeJacketsReported !== undefined) {
      return existingTrip.actualLifeJacketsReported;
    }
    return (Number(initVessel?.maxPassengers) || 0) + (crewMembers.length || initVessel?.minCrew || 0);
  });

  // ==========================================
  // BƯỚC 5: TẢI LÊN GIẤY TỜ ĐÍNH KÈM (CÓ TÁI SỬ DỤNG GIẤY TỜ DÀI HẠN)
  // ==========================================
  const hasRealUploadedFile = (doc?: UploadedDocument | null): boolean =>
    Boolean(
      doc &&
        (doc.serverUrl ||
          doc.storageKey ||
          (doc.previewUrl && doc.previewUrl.startsWith('data:')))
    );

  const isPlaceholderVesselDoc = (doc?: UploadedDocument | null): boolean =>
    Boolean(
      doc &&
        !hasRealUploadedFile(doc) &&
        (doc.id.startsWith('DOC-REG-') || doc.id.startsWith('DOC-SAFE-'))
    );

  const findLatestRealVesselDocFromHistory = (
    vesselId: string,
    category: 'REGISTRATION_CERT' | 'TECH_SAFETY_CERT' | 'CIVIL_INSURANCE'
  ): UploadedDocument | undefined => {
    const sortedTrips = [...existingTrips]
      .filter((t) => t.vesselId === vesselId && t.id !== existingTrip?.id)
      .sort((a, b) =>
        (b.submittedAt || b.scheduledDepartureTime || b.createdDate || '').localeCompare(
          a.submittedAt || a.scheduledDepartureTime || a.createdDate || ''
        )
      );

    for (const trip of sortedTrips) {
      const matched = (trip.uploadedDocuments || []).find(
        (d) =>
          d.category === category &&
          hasRealUploadedFile(d) &&
          !(d.serverUrl && fileStorageService.isServerUrlKnownMissing(d.serverUrl)) &&
          d.serverUploadStatus !== 'MISSING_ON_SERVER'
      );
      if (matched) {
        return {
          ...matched,
          isRequired: category === 'REGISTRATION_CERT' || category === 'TECH_SAFETY_CERT',
          isReusable: true,
          reusableSource: 'VESSEL',
          serverUploadStatus: undefined,
          serverUploadError: undefined,
        };
      }
    }
    return undefined;
  };

  // Hàm sinh danh mục các giấy tờ dài hạn tái sử dụng được (ưu tiên tuyệt đối tệp thật đã tải lên ở hồ sơ hiện tại hoặc chuyến trước của tàu)
  const buildReusableDocuments = (
    vesselId?: string,
    captainId?: string,
    targetCrewList = crewMembers,
    currentDocs: UploadedDocument[] = [],
    preserveCurrentVesselDocs = true
  ): UploadedDocument[] => {
    const curVessel = vessels.find((v) => v.id === (vesselId || selectedVesselId)) || vessels[0];
    const safeExpire = curVessel?.registryExpireDate ? formatDate(curVessel.registryExpireDate) : '15/08/2027';

    const crewListToEval =
      targetCrewList && targetCrewList.length > 0
        ? targetCrewList
        : (() => {
            const curCapt = crewCatalog.find((c) => c.id === (captainId || selectedCaptainId)) || crewCatalog[0];
            return curCapt
              ? [
                  {
                    crewId: curCapt.id,
                    fullName: curCapt.fullName,
                    positionTitle: curCapt.positionTitle,
                    certNumber: curCapt.certNumber,
                    certExpireDate: curCapt.certExpireDate,
                  },
                ]
              : [];
          })();

    const crewChecks = evaluateAllCrewCertificates(
      crewListToEval,
      crewCatalog,
      existingTrips,
      currentDocs,
      existingTrip?.id,
      todayIso
    );
    const reusableCrewDocs = buildReusableCrewDocEntries(crewChecks);
    if (!curVessel) {
      return [...reusableCrewDocs];
    }

    const resolveVesselDoc = (
      category: 'REGISTRATION_CERT' | 'TECH_SAFETY_CERT',
      fallbackStub: UploadedDocument
    ): UploadedDocument => {
      if (preserveCurrentVesselDocs) {
        const existingReal = currentDocs.find(
          (d) =>
            d.category === category &&
            (hasRealUploadedFile(d) || !isPlaceholderVesselDoc(d)) &&
            !isDocMissingOnServer(d)
        );
        if (existingReal) {
          return existingReal;
        }
      }
      const fromHistory = findLatestRealVesselDocFromHistory(curVessel.id, category);
      if (fromHistory) {
        return fromHistory;
      }
      if (preserveCurrentVesselDocs) {
        const existingAny = currentDocs.find((d) => d.category === category);
        if (existingAny) {
          return existingAny;
        }
      }
      return fallbackStub;
    };

    const defaultRegStub: UploadedDocument = {
      id: `DOC-REG-${curVessel.id}`,
      category: 'REGISTRATION_CERT',
      categoryName: 'Giấy đăng ký phương tiện thủy nội địa',
      fileName: `GCN_Dang_Ky_Tau_${curVessel.name.replace(/\s+/g, '_')}_${curVessel.regNumber}.pdf`,
      fileType: 'PDF',
      fileSize: '1.8 MB',
      uploadedAt: 'Hồ sơ lưu trữ điện tử',
      isRequired: true,
      isReusable: true,
      reusableSource: 'VESSEL',
      validUntil: 'Hiệu lực lâu dài',
      note: `Số hiệu: ĐK-QN/${curVessel.regNumber.replace('QNg-', '')}-VR-SB • Cảng đăng ký: Quảng Ngãi • Chủ phương tiện: ${curVessel.ownerName}`,
    };

    const defaultSafetyStub: UploadedDocument = {
      id: `DOC-SAFE-${curVessel.id}`,
      category: 'TECH_SAFETY_CERT',
      categoryName: 'Giấy CN an toàn kỹ thuật và BVMT',
      fileName: `GCN_AnToanKyThuat_BVMT_${curVessel.name.replace(/\s+/g, '_')}_VR-SB.pdf`,
      fileType: 'PDF',
      fileSize: '2.4 MB',
      uploadedAt: 'Hồ sơ lưu trữ điện tử',
      isRequired: true,
      isReusable: true,
      reusableSource: 'VESSEL',
      validUntil: safeExpire,
      note: `Đăng kiểm VR-SB cấp cho ${curVessel.name} (${curVessel.regNumber}), có hiệu lực đến ngày ${safeExpire}`,
    };

    const regDocEntry = resolveVesselDoc('REGISTRATION_CERT', defaultRegStub);
    const safetyDocEntry = resolveVesselDoc('TECH_SAFETY_CERT', defaultSafetyStub);

    const existingInsurance = preserveCurrentVesselDocs
      ? currentDocs.find((d) => d.category === 'CIVIL_INSURANCE')
      : undefined;
    const historyInsurance =
      !existingInsurance ? findLatestRealVesselDocFromHistory(curVessel.id, 'CIVIL_INSURANCE') : undefined;

    return [
      regDocEntry,
      safetyDocEntry,
      ...(historyInsurance ? [historyInsurance] : []),
      ...reusableCrewDocs,
    ];
  };

  const prevVesselIdForDocsRef = useRef<string>(selectedVesselId);
  const manuallyRemovedVesselCatsRef = useRef<Set<string>>(new Set());

  // Chuẩn hóa, khử trùng lặp và loại bỏ giấy tờ chứng chỉ thuyền viên cũ/thừa không thuộc đội ngũ hiện tại
  // (tránh tình trạng tồn tại đồng thời 2 bản .png/.jpg cho cùng 1 thuyền viên gây lỗi FILE-SRV ở Bước 6 dù Bước 5 báo đạt)
  const deduplicateAndCleanTripDocs = (
    docs: UploadedDocument[],
    activeCrew: TripCrewMemberInput[],
    catalog: CrewMember[],
    activeTripNum?: string
  ): UploadedDocument[] => {
    const scoreDoc = (d: UploadedDocument, index: number): number => {
      let score = 0;
      const missing = isDocMissingOnServer(d);
      const failed = isDocServerUploadFailed(d);
      if (!missing && !failed) score += 10000;
      else if (!missing) score += 2000;
      if (
        d.serverUrl &&
        !fileStorageService.isServerUrlKnownMissing(d.serverUrl) &&
        activeTripNum &&
        dossierArchiveService.isServerUrlOwnedByTrip(d.serverUrl, activeTripNum)
      ) {
        score += 1000;
      }
      if (
        (d.serverUrl && !fileStorageService.isServerUrlKnownMissing(d.serverUrl)) ||
        d.storageKey ||
        (d.previewUrl && d.previewUrl.startsWith('data:'))
      ) {
        score += 500;
      }
      if (
        !d.id.startsWith('DOC-CREW-') &&
        !d.id.startsWith('DOC-REG-') &&
        !d.id.startsWith('DOC-SAFE-')
      ) {
        score += 200;
      }
      score += index;
      return score;
    };

    const singleSlotCategories: UploadedDocument['category'][] = [
      'REGISTRATION_CERT',
      'TECH_SAFETY_CERT',
      'CIVIL_INSURANCE',
    ];
    const bestSingleSlot = new Map<
      UploadedDocument['category'],
      { doc: UploadedDocument; score: number }
    >();
    const bestCrewDocByIndex = new Map<number, { doc: UploadedDocument; score: number }>();
    const otherAndFeeDocs: UploadedDocument[] = [];
    const seenOtherIds = new Set<string>();

    const catalogByCrewIdx = activeCrew.map((cm) => {
      if (cm.crewId && !cm.crewId.startsWith('TEMP-')) {
        const byId = catalog.find((c) => c.id === cm.crewId);
        if (byId) return byId;
      }
      const cleanCert = (cm.certNumber || '').trim().toLowerCase();
      if (cleanCert && cleanCert !== 'cc-vr-sb-tạm') {
        const byCert = catalog.find((c) => c.certNumber.trim().toLowerCase() === cleanCert);
        if (byCert) return byCert;
      }
      const cleanName = (cm.fullName || '').trim().toLowerCase();
      if (cleanName) {
        const byName = catalog.find((c) => c.fullName.trim().toLowerCase() === cleanName);
        if (byName) return byName;
      }
      return undefined;
    });

    docs.forEach((doc, idx) => {
      const s = scoreDoc(doc, idx);

      if (singleSlotCategories.includes(doc.category)) {
        const prev = bestSingleSlot.get(doc.category);
        if (!prev || s >= prev.score) {
          bestSingleSlot.set(doc.category, { doc, score: s });
        }
        return;
      }

      if (doc.category === 'CREW_CERTIFICATE') {
        if (activeCrew.length === 0) {
          return;
        }
        // Khớp chính xác theo crewId / catalogId trước, sau đó mới đối chiếu số bằng hoặc tên
        let matchedIdx = activeCrew.findIndex(
          (cm, cIdx) =>
            Boolean(doc.crewId) &&
            (doc.crewId === cm.crewId ||
              (catalogByCrewIdx[cIdx]?.id && doc.crewId === catalogByCrewIdx[cIdx]?.id))
        );
        if (matchedIdx < 0) {
          matchedIdx = activeCrew.findIndex((cm, cIdx) =>
            doesDocMatchCrewMember(doc, cm, catalogByCrewIdx[cIdx])
          );
        }
        // Loại bỏ hoàn toàn chứng chỉ mồ côi của thuyền viên không còn trong đội ngũ trực ca
        if (matchedIdx < 0) {
          return;
        }
        const normalizedDoc: UploadedDocument =
          doc.crewId === activeCrew[matchedIdx].crewId
            ? doc
            : { ...doc, crewId: activeCrew[matchedIdx].crewId };
        const prev = bestCrewDocByIndex.get(matchedIdx);
        if (!prev || s >= prev.score) {
          bestCrewDocByIndex.set(matchedIdx, { doc: normalizedDoc, score: s });
        }
        return;
      }

      if (!seenOtherIds.has(doc.id)) {
        seenOtherIds.add(doc.id);
        otherAndFeeDocs.push(doc);
      }
    });

    const hasRealFeeReceipt = otherAndFeeDocs.some(
      (d) =>
        d.category === 'FEE_RECEIPT' &&
        (Boolean(d.storageKey) ||
          Boolean(d.serverUrl) ||
          Boolean(d.previewUrl && d.previewUrl.startsWith('data:')))
    );
    const cleanedOtherAndFee = otherAndFeeDocs.filter((d) => {
      if (
        d.category === 'FEE_RECEIPT' &&
        hasRealFeeReceipt &&
        !d.storageKey &&
        !d.serverUrl &&
        !(d.previewUrl && d.previewUrl.startsWith('data:'))
      ) {
        return false;
      }
      return true;
    });

    const result: UploadedDocument[] = [];
    for (const cat of singleSlotCategories) {
      const entry = bestSingleSlot.get(cat);
      if (entry) result.push(entry.doc);
    }
    for (let i = 0; i < activeCrew.length; i++) {
      const entry = bestCrewDocByIndex.get(i);
      if (entry) result.push(entry.doc);
    }
    result.push(...cleanedOtherAndFee);
    return result;
  };

  const [uploadedDocuments, setUploadedDocuments] = useState<UploadedDocument[]>(() => {
    if (existingTrip?.uploadedDocuments && existingTrip.uploadedDocuments.length > 0) {
      return deduplicateAndCleanTripDocs(
        existingTrip.uploadedDocuments,
        crewMembers,
        crewCatalog,
        existingTrip.tripNumber
      );
    }
    const initVessel = vessels.find((v) => v.id === selectedVesselId) || vessels[0];
    const initCrewChecks = evaluateAllCrewCertificates(
      crewMembers,
      crewCatalog,
      existingTrips,
      [],
      undefined,
      todayIso
    );
    const initCrewDocs = buildReusableCrewDocEntries(initCrewChecks);
    if (!initVessel) {
      return [...initCrewDocs];
    }
    const historyReg = findLatestRealVesselDocFromHistory(initVessel.id, 'REGISTRATION_CERT');
    const historySafety = findLatestRealVesselDocFromHistory(initVessel.id, 'TECH_SAFETY_CERT');
    const historyIns = findLatestRealVesselDocFromHistory(initVessel.id, 'CIVIL_INSURANCE');
    return [
      historyReg || {
        id: `DOC-REG-${initVessel.id}`,
        category: 'REGISTRATION_CERT',
        categoryName: 'Giấy đăng ký phương tiện thủy nội địa',
        fileName: `GCN_Dang_Ky_Tau_${initVessel.name.replace(/\s+/g, '_')}_${initVessel.regNumber}.pdf`,
        fileType: 'PDF',
        fileSize: '1.8 MB',
        uploadedAt: 'Hồ sơ lưu trữ điện tử',
        isRequired: true,
        isReusable: true,
        reusableSource: 'VESSEL',
        validUntil: 'Hiệu lực lâu dài',
        note: `Số hiệu: ĐK-QN/${initVessel.regNumber.replace('QNg-', '')}-VR-SB • Cảng đăng ký: Quảng Ngãi • Chủ phương tiện: ${initVessel.ownerName}`,
      },
      historySafety || {
        id: `DOC-SAFE-${initVessel.id}`,
        category: 'TECH_SAFETY_CERT',
        categoryName: 'Giấy CN an toàn kỹ thuật và BVMT',
        fileName: `GCN_AnToanKyThuat_BVMT_${initVessel.name.replace(/\s+/g, '_')}_VR-SB.pdf`,
        fileType: 'PDF',
        fileSize: '2.4 MB',
        uploadedAt: 'Hồ sơ lưu trữ điện tử',
        isRequired: true,
        isReusable: true,
        reusableSource: 'VESSEL',
        validUntil: formatDate(initVessel.registryExpireDate),
        note: `Đăng kiểm VR-SB cấp cho ${initVessel.name} (${initVessel.regNumber}), có hiệu lực đến ngày ${formatDate(initVessel.registryExpireDate)}`,
      },
      ...(historyIns ? [historyIns] : []),
      ...initCrewDocs,
    ];
  });

  // State hỗ trợ form tải tệp ở Bước 5 & mã giao dịch lệ phí (R11)
  // Chỉ giữ mã GD khi hồ sơ có ảnh/tệp biên lai thực tế; không có ảnh biên lai thì để trống
  const [feeTransactionCode, setFeeTransactionCode] = useState<string>(() => {
    const hasExistingFeeImage = Boolean(
      existingTrip?.uploadedDocuments?.some(
        (d) => d.category === 'FEE_RECEIPT' && hasRealUploadedFile(d)
      )
    );
    return hasExistingFeeImage ? existingTrip?.feeTransactionCode || '' : '';
  });
  const [selectedDocCategory, setSelectedDocCategory] = useState<UploadedDocument['category']>('FEE_RECEIPT');
  const [selectedCertCrewId, setSelectedCertCrewId] = useState<string>('');
  const [docNoteInput, setDocNoteInput] = useState<string>('');
  const [previewDocModal, setPreviewDocModal] = useState<UploadedDocument | null>(null);
  const docFileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const step5CrewUploadInputRef = useRef<HTMLInputElement>(null);
  const step5UploadTargetCrewIdRef = useRef<string | null>(null);
  const [uploadingCrewCertId, setUploadingCrewCertId] = useState<string | null>(null);
  const quickUploadCategoryRef = useRef<UploadedDocument['category'] | null>(null);
  const [uploadingCategory, setUploadingCategory] = useState<UploadedDocument['category'] | null>(null);
  const [aiPendingDocIds, setAiPendingDocIds] = useState<Record<string, boolean>>({});
  const [aiPendingCrewIds, setAiPendingCrewIds] = useState<Record<string, boolean>>({});
  const autoScannedAiKeysRef = useRef<Set<string>>(new Set());

  const setDocAiPending = (docId: string | undefined, pending: boolean) => {
    if (!docId) return;
    setAiPendingDocIds((prev) => {
      if (pending) return prev[docId] ? prev : { ...prev, [docId]: true };
      if (!prev[docId]) return prev;
      const next = { ...prev };
      delete next[docId];
      return next;
    });
  };

  const setCrewAiPending = (crewId: string | undefined, pending: boolean) => {
    if (!crewId) return;
    setAiPendingCrewIds((prev) => {
      if (pending) return prev[crewId] ? prev : { ...prev, [crewId]: true };
      if (!prev[crewId]) return prev;
      const next = { ...prev };
      delete next[crewId];
      return next;
    });
  };

  const isDocUploadedToServer = (doc?: UploadedDocument): boolean => {
    if (!doc) return false;
    if (doc.serverUploadStatus === 'FAILED' || doc.serverUploadStatus === 'MISSING_ON_SERVER') {
      return false;
    }
    if (doc.serverUrl && fileStorageService.isServerUrlKnownMissing(doc.serverUrl)) {
      return false;
    }
    return doc.serverUploadStatus === 'UPLOADED' || Boolean(doc.serverUrl);
  };

  // Phân loại vai trò để lọc danh bạ thuyền viên theo đúng chức danh ở Bước 2
  const getCrewRoleFilterMeta = (positionTitle: string, rowIndex: number) => {
    const normTitle = normalizeVietnameseText(positionTitle || '');
    if (normTitle.includes('thuyen truong') || (!normTitle && rowIndex === 0)) {
      return {
        label: 'Thuyền trưởng',
        searchPlaceholder: 'Tìm thuyền trưởng theo tên...',
        matches: (c: CrewMember) =>
          c.position === 'CAPTAIN' ||
          normalizeVietnameseText(c.positionTitle || '').includes('thuyen truong'),
      };
    }
    if (normTitle.includes('may truong') || (!normTitle && rowIndex === 1)) {
      return {
        label: 'Máy trưởng',
        searchPlaceholder: 'Tìm máy trưởng theo tên...',
        matches: (c: CrewMember) =>
          c.position === 'CHIEF_ENGINEER' ||
          normalizeVietnameseText(c.positionTitle || '').includes('may truong'),
      };
    }
    if (normTitle.includes('thuy thu') || (!normTitle && rowIndex >= 2)) {
      return {
        label: 'Thủy thủ',
        searchPlaceholder: 'Tìm thủy thủ theo tên...',
        matches: (c: CrewMember) =>
          c.position === 'DECKHAND' ||
          normalizeVietnameseText(c.positionTitle || '').includes('thuy thu'),
      };
    }
    if (normTitle.includes('tho may')) {
      return {
        label: 'Thợ máy',
        searchPlaceholder: 'Tìm thợ máy theo tên...',
        matches: (c: CrewMember) =>
          c.position === 'ENGINEER_ASSISTANT' ||
          normalizeVietnameseText(c.positionTitle || '').includes('tho may'),
      };
    }
    return {
      label: 'Thuyền viên',
      searchPlaceholder: 'Tìm thuyền viên theo tên...',
      matches: () => true,
    };
  };

  // ==========================================
  // BƯỚC 6: NỘP HỒ SƠ (THẨM ĐỊNH 12 QUY TẮC & NỘP)
  // ==========================================
  const [acceptedWarningConsent, setAcceptedWarningConsent] = useState<boolean>(false);
  const [step6RuleFilter, setStep6RuleFilter] = useState<'ALL' | 'FAILED' | 'WARNING' | 'PASSED'>('ALL');
  const [previewModalOpen, setPreviewModalOpen] = useState<boolean>(false);
  const [previewTab, setPreviewTab] = useState<'GENERAL' | 'CREW' | 'PASSENGER'>('GENERAL');
  const [isSubmittingTrip, setIsSubmittingTrip] = useState<boolean>(false);
  const [isCopyingPrevTrip, setIsCopyingPrevTrip] = useState<boolean>(false);
  const [retryingServerDocId, setRetryingServerDocId] = useState<string | null>(null);
  const [isSyncingReusedDocs, setIsSyncingReusedDocs] = useState<boolean>(false);
  const [batchAiProgress, setBatchAiProgress] = useState<{
    running: boolean;
    current: number;
    total: number;
    label: string;
    retryNotice?: string;
  } | null>(null);
  const batchAiCancelRef = useRef<boolean>(false);
  const copiedCrossTripUrlsRef = useRef<Set<string>>(new Set());

  // Chat hướng dẫn AI state
  const [showAiChatDrawer, setShowAiChatDrawer] = useState<boolean>(false);
  const [aiChatInput, setAiChatInput] = useState<string>('');
  const [aiChatMessages, setAiChatMessages] = useState<{ role: 'user' | 'assistant'; text: string }[]>([
    {
      role: 'assistant',
      text: 'Xin chào Thuyền trưởng! Tôi là Trợ lý AI hỗ trợ kê khai hồ sơ cấp lệnh VR-SB (6 bước). Anh/chị cần hướng dẫn điền mục nào, tải giấy tờ hoặc muốn kiểm tra hồ sơ, xin hãy nhắn tại đây!',
    },
  ]);
  const [isAiReplying, setIsAiReplying] = useState<boolean>(false);

  // Lấy tàu được chọn
  const selectedVessel = useMemo(() => {
    return vessels.find((v) => v.id === selectedVesselId) || vessels[0];
  }, [vessels, selectedVesselId]);

  // Danh sách giấy tờ hiệu lực duy nhất (đã khử trùng lặp .png/.jpg & loại bỏ chứng chỉ thừa) dùng chung giữa Bước 5, Bước 6 và khi nộp hồ sơ
  const activeUploadedDocuments = useMemo(() => {
    return deduplicateAndCleanTripDocs(
      uploadedDocuments,
      crewMembers,
      crewCatalog,
      existingTrip?.tripNumber || stableNewTripNumberRef.current
    );
  }, [uploadedDocuments, crewMembers, crewCatalog, existingTrip?.tripNumber]);

  const hasFeeReceiptImage = useMemo(() => {
    return activeUploadedDocuments.some(
      (d) => d.category === 'FEE_RECEIPT' && hasRealUploadedFile(d)
    );
  }, [activeUploadedDocuments]);

  // Nếu không có ảnh/tệp biên lai thì mã giao dịch luôn để trống
  useEffect(() => {
    if (!hasFeeReceiptImage && feeTransactionCode !== '') {
      setFeeTransactionCode('');
    }
  }, [hasFeeReceiptImage, feeTransactionCode]);

  const verifiedServerUrlsRef = useRef<Set<string>>(new Set());
  const lastMissingAlertKeyRef = useRef<string>('');
  const [confirmedMissingUrls, setConfirmedMissingUrls] = useState<string[]>([]);

  // Đánh giá toàn hệ thống trạng thái chứng chỉ của từng thuyền viên trong chuyến
  const crewCertChecks = useMemo(() => {
    return evaluateAllCrewCertificates(
      crewMembers,
      crewCatalog,
      existingTrips,
      activeUploadedDocuments,
      existingTrip?.id,
      todayIso
    );
  }, [
    crewMembers,
    crewCatalog,
    existingTrips,
    activeUploadedDocuments,
    existingTrip?.id,
    todayIso,
    confirmedMissingUrls,
  ]);

  const missingOrExpiredCrewCerts = useMemo(() => {
    return crewCertChecks.filter((c) => c.requiresStep5Upload);
  }, [crewCertChecks]);

  // Kiểm tra chủ động sự tồn tại vật lý của tệp trên máy chủ đối với tài khoản chủ tàu
  // để phát hiện sớm lỗi "Tệp không còn trên máy chủ – vui lòng tải lại" ngay ở Bước 2 và Bước 5
  useEffect(() => {
    if (!isCaptain) return;

    const candidates: Array<{
      serverUrl: string;
      storageKey?: string;
      previewUrl?: string;
    }> = [];

    for (const d of activeUploadedDocuments) {
      if (
        d.serverUrl &&
        d.serverUrl.startsWith('/api/dossiers/') &&
        d.serverUploadStatus !== 'MISSING_ON_SERVER' &&
        !verifiedServerUrlsRef.current.has(d.serverUrl)
      ) {
        candidates.push({
          serverUrl: d.serverUrl,
          storageKey: d.storageKey,
          previewUrl: d.previewUrl,
        });
      }
    }

    for (const check of crewCertChecks) {
      const att = check.reusableAttachment || check.matchedCatalogCrew?.certDocument;
      if (
        att?.serverUrl &&
        att.serverUrl.startsWith('/api/dossiers/') &&
        !verifiedServerUrlsRef.current.has(att.serverUrl)
      ) {
        candidates.push({
          serverUrl: att.serverUrl,
          storageKey: att.storageKey,
          previewUrl: att.previewUrl,
        });
      }
    }

    if (candidates.length === 0) return;

    // Khử trùng lặp theo serverUrl
    const uniqueByUrl = new Map<
      string,
      { serverUrl: string; storageKey?: string; previewUrl?: string }
    >();
    for (const c of candidates) {
      if (!uniqueByUrl.has(c.serverUrl)) {
        uniqueByUrl.set(c.serverUrl, c);
      }
      verifiedServerUrlsRef.current.add(c.serverUrl);
    }

    let cancelled = false;
    (async () => {
      const missingUrlsFound: string[] = [];
      await Promise.all(
        Array.from(uniqueByUrl.values()).map(async (item) => {
          const status = await fileStorageService.checkServerFileExists(item.serverUrl);
          if (status !== 'NOT_FOUND') return;
          // Nếu máy hiện tại còn bản dữ liệu cục bộ (data: hoặc IndexedDB) thì chưa coi là mất hẳn
          if (item.previewUrl && item.previewUrl.startsWith('data:')) return;
          if (item.storageKey) {
            const cached = await fileStorageService.readCachedFileFromIndexedDB(item.storageKey);
            if (cached) return;
          }
          fileStorageService.markServerUrlMissing(item.serverUrl);
          missingUrlsFound.push(item.serverUrl);
        })
      );

      if (cancelled || missingUrlsFound.length === 0) return;

      const missingSet = new Set(missingUrlsFound);
      setConfirmedMissingUrls((prev) => {
        const next = new Set(prev);
        missingUrlsFound.forEach((u) => next.add(u));
        return Array.from(next);
      });
      setUploadedDocuments((prev) =>
        prev.map((d) =>
          d.serverUrl && missingSet.has(d.serverUrl)
            ? {
                ...d,
                serverUploadStatus: 'MISSING_ON_SERVER',
                serverUploadError: FILE_NOT_FOUND_ON_SERVER_MESSAGE,
              }
            : d
        )
      );
    })();

    return () => {
      cancelled = true;
    };
  }, [isCaptain, currentStep, activeUploadedDocuments, crewCertChecks]);

  // Tổng hợp danh sách giấy tờ bị lỗi "Tệp không còn trên máy chủ – vui lòng tải lại" cho Bước 2 và Bước 5
  const missingServerDocsInfo = useMemo(() => {
    const confirmedSet = new Set(confirmedMissingUrls);
    const isDocTrulyMissingOnServer = (
      doc?: Pick<UploadedDocument, 'serverUrl' | 'storageKey' | 'previewUrl' | 'serverUploadStatus'> | null
    ): boolean => {
      if (!doc) return false;
      if (isDocMissingOnServer(doc)) return true;
      return Boolean(doc.serverUrl && confirmedSet.has(doc.serverUrl));
    };

    const crewMissingItems: Array<{
      key: string;
      crewId: string;
      fullName: string;
      positionTitle: string;
      fileName: string;
    }> = [];
    const matchedMissingCrewDocIds = new Set<string>();
    const seenCrewIds = new Set<string>();

    crewMembers.forEach((cm, idx) => {
      const check = crewCertChecks[idx];
      const matchedDoc =
        check?.currentStep5Doc ||
        activeUploadedDocuments.find((d) => doesDocMatchCrewMember(d, cm, check?.matchedCatalogCrew));
      const fallbackAtt = !matchedDoc
        ? check?.reusableAttachment || check?.matchedCatalogCrew?.certDocument
        : undefined;
      const targetDoc = matchedDoc || fallbackAtt;

      if (targetDoc && isDocTrulyMissingOnServer(targetDoc) && !seenCrewIds.has(cm.crewId)) {
        seenCrewIds.add(cm.crewId);
        if (matchedDoc?.id) matchedMissingCrewDocIds.add(matchedDoc.id);
        crewMissingItems.push({
          key: `crew-${cm.crewId}-${idx}`,
          crewId: cm.crewId,
          fullName: cm.fullName || '(Chưa nhập họ tên)',
          positionTitle: cm.positionTitle || 'Thuyền viên',
          fileName: targetDoc.fileName || 'Chứng chỉ chuyên môn',
        });
      }
    });

    const step5OnlyMissingItems: Array<{
      key: string;
      category: UploadedDocument['category'];
      label: string;
      fileName: string;
    }> = [];

    for (const d of activeUploadedDocuments) {
      if (!isDocTrulyMissingOnServer(d)) continue;
      if (d.category === 'CREW_CERTIFICATE') {
        if (matchedMissingCrewDocIds.has(d.id)) continue;
        const crewId = d.crewId || '';
        if (crewId && seenCrewIds.has(crewId)) continue;
        if (crewId) seenCrewIds.add(crewId);
        crewMissingItems.push({
          key: `crew-doc-${d.id}`,
          crewId,
          fullName: d.note || d.categoryName || 'Thuyền viên',
          positionTitle: 'Chứng chỉ thuyền viên',
          fileName: d.fileName || d.categoryName,
        });
        continue;
      }

      const categoryLabelMap: Record<UploadedDocument['category'], string> = {
        REGISTRATION_CERT: 'Giấy CN đăng ký phương tiện',
        TECH_SAFETY_CERT: 'Giấy CN an toàn kỹ thuật & BVMT',
        CIVIL_INSURANCE: 'Bảo hiểm trách nhiệm dân sự',
        FEE_RECEIPT: 'Biên lai nộp phí, lệ phí cảng vụ',
        CREW_CERTIFICATE: 'Chứng chỉ chuyên môn thuyền viên',
        OTHER: 'Giấy tờ, biên bản khác',
      };
      step5OnlyMissingItems.push({
        key: `cat-${d.id}`,
        category: d.category,
        label: categoryLabelMap[d.category] || d.categoryName || 'Giấy tờ đính kèm',
        fileName: d.fileName || d.categoryName,
      });
    }

    const allMissingItems: Array<
      | {
          key: string;
          type: 'CREW';
          crewId: string;
          label: string;
          fileName: string;
        }
      | {
          key: string;
          type: 'CATEGORY';
          category: UploadedDocument['category'];
          label: string;
          fileName: string;
        }
    > = [
      ...step5OnlyMissingItems.map((item) => ({
        key: item.key,
        type: 'CATEGORY' as const,
        category: item.category,
        label: item.label,
        fileName: item.fileName,
      })),
      ...crewMissingItems.map((item) => ({
        key: item.key,
        type: 'CREW' as const,
        crewId: item.crewId,
        label: `${item.positionTitle}: ${item.fullName}`,
        fileName: item.fileName,
      })),
    ];

    return {
      crewMissingItems,
      step5OnlyMissingItems,
      allMissingItems,
      hasStep2Missing: crewMissingItems.length > 0,
      hasStep5Missing: allMissingItems.length > 0,
    };
  }, [crewMembers, crewCertChecks, activeUploadedDocuments, confirmedMissingUrls]);

  // Tự động thông báo lỗi cho tài khoản chủ tàu khi vào Bước 2 hoặc Bước 5 nếu hồ sơ có tệp không còn trên máy chủ
  useEffect(() => {
    if (!isCaptain) return;

    if (currentStep === 2 && missingServerDocsInfo.hasStep2Missing) {
      const alertKey = `step2::${missingServerDocsInfo.crewMissingItems.map((i) => `${i.crewId}:${i.fileName}`).join('|')}`;
      if (lastMissingAlertKeyRef.current !== alertKey) {
        lastMissingAlertKeyRef.current = alertKey;
        const names = missingServerDocsInfo.crewMissingItems
          .map((i) => `${i.positionTitle} ${i.fullName} (${i.fileName})`)
          .join(', ');
        showToast(
          'error',
          `Bước 2: Có ${missingServerDocsInfo.crewMissingItems.length} chứng chỉ thuyền viên lỗi "${FILE_NOT_FOUND_ON_SERVER_MESSAGE}": ${names}.`
        );
      }
      return;
    }

    if (currentStep === 5 && missingServerDocsInfo.hasStep5Missing) {
      const alertKey = `step5::${missingServerDocsInfo.allMissingItems.map((i) => `${i.key}:${i.fileName}`).join('|')}`;
      if (lastMissingAlertKeyRef.current !== alertKey) {
        lastMissingAlertKeyRef.current = alertKey;
        const names = missingServerDocsInfo.allMissingItems
          .map((i) => `${i.label} (${i.fileName})`)
          .join(', ');
        showToast(
          'error',
          `Bước 5: Có ${missingServerDocsInfo.allMissingItems.length} giấy tờ lỗi "${FILE_NOT_FOUND_ON_SERVER_MESSAGE}": ${names}.`
        );
      }
      return;
    }

    if (currentStep !== 2 && currentStep !== 5) {
      lastMissingAlertKeyRef.current = '';
    }
  }, [isCaptain, currentStep, missingServerDocsInfo]);

  // Cập nhật thông số mớn nước & tự động đồng bộ thuyền trưởng theo tàu khi đổi tàu trên hồ sơ mới
  useEffect(() => {
    if (selectedVessel) {
      if (!existingTrip || existingTrip.vesselId !== selectedVesselId) {
        setDraftForward(selectedVessel.draftForward || 0.6);
        setDraftAft(selectedVessel.draftAft || 0.9);
      }
      if (isCaptain) {
        lifeJacketsManuallyEditedRef.current = false;
        setActualLifeJackets((Number(selectedVessel.maxPassengers) || 0) + 3);
      } else if (!existingTrip) {
        lifeJacketsManuallyEditedRef.current = false;
        setActualLifeJackets(
          (Number(selectedVessel.maxPassengers) || 0) +
            (crewMembers.length || selectedVessel.minCrew || 0)
        );
      }
      if (!existingTrip) {
        const vesselCaptain = crewCatalog.find(
          (c) => c.position === 'CAPTAIN' && c.assignedVesselId === selectedVessel.id
        );
        if (vesselCaptain) {
          setSelectedCaptainId(vesselCaptain.id);
          setCrewMembers((prev) => {
            const captainRow = {
              crewId: vesselCaptain.id,
              fullName: vesselCaptain.fullName,
              positionTitle: 'Thuyền trưởng',
              certNumber: vesselCaptain.certNumber,
              certExpireDate: vesselCaptain.certExpireDate,
              nationality: vesselCaptain.nationality || 'Việt Nam',
              birthDate: vesselCaptain.birthDate || '',
              birthPlace: vesselCaptain.birthPlace || 'Lý Sơn, Quảng Ngãi',
              passportNumber: vesselCaptain.citizenId || '',
            };
            const idx = prev.findIndex((m) => m.positionTitle.toLowerCase().includes('thuyền trưởng'));
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = { ...next[idx], ...captainRow };
              return next;
            }
            return [captainRow, ...prev];
          });
        }
      }
    }
  }, [selectedVesselId]);

  // Mặc định số áo phao có sẵn trên tàu: tài khoản chủ tàu luôn đồng bộ đúng bằng sức chở (maxPassengers) + 3 thuyền viên; nhóm khác = sức chở + số thuyền viên
  useEffect(() => {
    if (!selectedVessel || lifeJacketsManuallyEditedRef.current) return;
    if (isCaptain) {
      setActualLifeJackets((Number(selectedVessel.maxPassengers) || 0) + 3);
      return;
    }
    if (!existingTrip) {
      const nextDefault =
        (Number(selectedVessel.maxPassengers) || 0) +
        (crewMembers.length || selectedVessel.minCrew || 0);
      setActualLifeJackets(nextDefault);
    }
  }, [
    existingTrip,
    isCaptain,
    selectedVessel?.id,
    selectedVessel?.maxPassengers,
    selectedVessel?.minCrew,
    crewMembers.length,
  ]);

  useEffect(() => {
    if (!selectedVessel) return;
    const vesselChanged = prevVesselIdForDocsRef.current !== selectedVessel.id;
    prevVesselIdForDocsRef.current = selectedVessel.id;
    if (vesselChanged) {
      manuallyRemovedVesselCatsRef.current.clear();
    }

    setUploadedDocuments((prevDocs) => {
      const reusableRaw = buildReusableDocuments(
        selectedVessel.id,
        selectedCaptainId,
        crewMembers,
        prevDocs,
        !vesselChanged
      );
      const reusable = !vesselChanged
        ? reusableRaw.filter((d) => !manuallyRemovedVesselCatsRef.current.has(d.category))
        : reusableRaw;

      const draftTripNum =
        existingTrip?.tripNumber || stableNewTripNumberRef.current || '';
      const activeCrewIdsInPrevOwned = new Set(
        prevDocs
          .filter(
            (d) =>
              d.category === 'CREW_CERTIFICATE' &&
              d.crewId &&
              !isDocMissingOnServer(d) &&
              !isDocServerUploadFailed(d) &&
              (!d.id.startsWith('DOC-CREW-') ||
                (Boolean(d.serverUrl) &&
                  Boolean(draftTripNum) &&
                  dossierArchiveService.isServerUrlOwnedByTrip(d.serverUrl, draftTripNum)))
          )
          .map((d) => d.crewId!)
      );

      const dedupedReusable = reusable.filter(
        (d) => !(d.category === 'CREW_CERTIFICATE' && d.crewId && activeCrewIdsInPrevOwned.has(d.crewId))
      );

      const hasReusableInsurance = dedupedReusable.some((d) => d.category === 'CIVIL_INSURANCE');

      // Giữ lại toàn bộ tệp nộp theo chuyến + tệp CREW_CERTIFICATE mới tải trực tiếp hoặc đã copy về thư mục hồ sơ hiện tại
      const preserved = prevDocs.filter((d) => {
        if (d.category === 'REGISTRATION_CERT' || d.category === 'TECH_SAFETY_CERT') {
          return false; // Đã được giữ nguyên (nếu có tệp thật) trong dedupedReusable
        }
        if (d.category === 'CIVIL_INSURANCE' && hasReusableInsurance) {
          return false;
        }
        if (d.category === 'CREW_CERTIFICATE') {
          return (
            !d.id.startsWith('DOC-CREW-') ||
            (Boolean(d.serverUrl) &&
              Boolean(draftTripNum) &&
              dossierArchiveService.isServerUrlOwnedByTrip(d.serverUrl, draftTripNum))
          );
        }
        return true;
      });
      return deduplicateAndCleanTripDocs(
        [...dedupedReusable, ...preserved],
        crewMembers,
        crewCatalog,
        draftTripNum
      );
    });
  }, [selectedVesselId, selectedCaptainId, crewMembers, crewCatalog]);

  // Thời gian rời bến ghép từ Ngày + Giờ + Phút
  const fullDepartureTime = useMemo(() => {
    return `${departureDate}T${departureHour}:${departureMinute}`;
  }, [departureDate, departureHour, departureMinute]);

  const currentTripSchedule = useMemo(
    () => ({
      scheduledDepartureTime: fullDepartureTime,
      routeId: selectedRouteId,
      status: existingTrip?.status || ('NHAP' as const),
      actualDepartureTime: existingTrip?.actualDepartureTime,
    }),
    [fullDepartureTime, selectedRouteId, existingTrip?.status, existingTrip?.actualDepartureTime]
  );

  const currentScheduleWindow = useMemo(
    () => RulesEngine.computeTripScheduleWindow(currentTripSchedule, routes),
    [currentTripSchedule, routes]
  );

  // Kiểm tra xung đột Thuyền trưởng trùng khoảng thời gian (ngày, giờ) xuất bến/hành trình (thời gian thực)
  const captainConflictsById = useMemo(() => {
    const map = new Map<
      string,
      ReturnType<typeof RulesEngine.findCaptainActiveConflicts>
    >();
    crewCatalog
      .filter((c) => c.position === 'CAPTAIN')
      .forEach((c) => {
        const conflicts = RulesEngine.findCaptainActiveConflicts(
          { crewId: c.id, fullName: c.fullName, certNumber: c.certNumber },
          existingTrip?.id,
          selectedVesselId,
          existingTrips,
          currentTripSchedule,
          routes
        );
        if (conflicts.length > 0) {
          map.set(c.id, conflicts);
        }
      });
    return map;
  }, [crewCatalog, existingTrip?.id, selectedVesselId, existingTrips, currentTripSchedule, routes]);

  const activeCaptainRow = useMemo(() => {
    return (
      crewMembers.find((m) => {
        const lower = (m.positionTitle || '').toLowerCase();
        return lower.includes('thuyền trưởng') || lower.includes('captain');
      }) || crewMembers[0]
    );
  }, [crewMembers]);

  const selectedCaptainActiveConflicts = useMemo(() => {
    if (!activeCaptainRow) return [];
    return RulesEngine.findCaptainActiveConflicts(
      {
        crewId: activeCaptainRow.crewId,
        fullName: activeCaptainRow.fullName,
        certNumber: activeCaptainRow.certNumber,
      },
      existingTrip?.id,
      selectedVesselId,
      existingTrips,
      currentTripSchedule,
      routes
    );
  }, [activeCaptainRow, existingTrip?.id, selectedVesselId, existingTrips, currentTripSchedule, routes]);

  // Hồ sơ đối tượng hiện tại
  const currentDraftTrip = useMemo<Partial<TripRecord>>(() => {
    const route = routes.find((r) => r.id === selectedRouteId) || routes[0];
    const depPort = ports.find((p) => p.id === departurePortId) || ports[0];
    const arrPort = ports.find((p) => p.id === arrivalPortId) || ports[1];
    const catalogCapt = crewCatalog.find((c) => c.id === selectedCaptainId) || crewCatalog[0];
    const captainId = activeCaptainRow?.crewId || catalogCapt?.id || '';
    const captainName = activeCaptainRow?.fullName || catalogCapt?.fullName || currentUser.fullName;
    const captainCertNo = activeCaptainRow?.certNumber || catalogCapt?.certNumber || '';
    const captainCertExpireDate =
      activeCaptainRow?.certExpireDate || catalogCapt?.certExpireDate || '';

    return {
      ...(existingTrip || {}),
      id: existingTrip?.id || stableNewTripIdRef.current,
      tripNumber: existingTrip?.tripNumber || stableNewTripNumberRef.current,
      vesselId: selectedVessel?.id,
      vesselName: selectedVessel?.name,
      vesselRegNumber: selectedVessel?.regNumber,
      vesselType: selectedVessel?.vesselType,
      callSign: selectedVessel?.callSign || selectedVessel?.regNumber,
      imoNumber: imoNumber || undefined,
      movementType: movementType,
      tripSeqOfDay: tripSeqOfDay,
      routeId: route?.id,
      routeName: route?.name,
      departurePortId: depPort?.id,
      departurePortName: depPort?.name,
      arrivalPortId: arrPort?.id,
      arrivalPortName: arrPort?.name,
      scheduledDepartureTime: fullDepartureTime,
      createdDate: departureDate,
      captainId,
      captainName,
      captainCertNo,
      captainCertExpireDate,
      crewMembers: crewMembers,
      passengerCount: passengers.length,
      passengers: passengers,
      cargoTons: cargoTons,
      cargoDescription: cargoDescription,
      hasTransitCargo: hasTransitCargo,
      transitCargoDescription: transitCargoDescription,
      berthLocation: berthLocation,
      draftForward: draftForward,
      draftAft: draftAft,
      deadweightTons: selectedVessel?.deadweightTons || selectedVessel?.maxCargoTons,
      lengthOverall: selectedVessel?.lengthOverall,
      beamMax: selectedVessel?.beamMax,
      airDraft: selectedVessel?.airDraft,
      grossTonnage: selectedVessel?.grossTonnage,
      netTonnage: selectedVessel?.netTonnage,
      actualLifeJacketsReported: actualLifeJackets,
      isDeclaredByPortStaff: declaredByStaff,
      actualDeclarantName: declaredByStaff ? declarantName : currentUser.fullName,
      declarantPhone: declarantPhone,
      staffDeclarationReason: declaredByStaff ? staffReason : undefined,
      uploadedDocuments: activeUploadedDocuments,
      feeTransactionCode: hasFeeReceiptImage && feeTransactionCode.trim() ? feeTransactionCode.trim() : undefined,
      confirmedAt: new Date().toISOString(),
      confirmationDevice: navigator.userAgent.includes('Mobile')
        ? 'Điện thoại di động (Mobile Browser)'
        : 'Máy tính cá nhân (Desktop Browser)',
    };
  }, [
    existingTrip,
    existingTrips,
    selectedVessel,
    movementType,
    tripSeqOfDay,
    selectedRouteId,
    departurePortId,
    arrivalPortId,
    fullDepartureTime,
    departureDate,
    selectedCaptainId,
    crewMembers,
    passengers,
    cargoTons,
    cargoDescription,
    hasTransitCargo,
    transitCargoDescription,
    berthLocation,
    draftForward,
    draftAft,
    actualLifeJackets,
    declaredByStaff,
    declarantName,
    declarantPhone,
    staffReason,
    imoNumber,
    activeUploadedDocuments,
    hasFeeReceiptImage,
    feeTransactionCode,
    routes,
    ports,
    crewCatalog,
    currentUser,
  ]);

  const activeBpStops = useMemo(
    () => repository.getDeNghiDungs().filter((d) => d.trangThai === 'dang_hieu_luc'),
    [existingTrip?.id, existingTrips.length]
  );

  // Theo quy trình mới (Mục 4.3), Biên phòng chỉ kiểm soát sau khi ĐÃ CẤP PHÉP (DA_CAP_PHEP), không chặn trước cấp phép.
  const isBpBlocked = false;

  // Đánh giá 12 quy tắc an toàn tự động (R1–R12)
  const evaluation = useMemo(() => {
    return RulesEngine.evaluateAllRules(
      currentDraftTrip,
      selectedVessel,
      crewMembers,
      weather,
      existingTrips,
      rulesConfig,
      activeBpStops,
      { context: 'SUBMIT', routes }
    );
  }, [currentDraftTrip, selectedVessel, crewMembers, weather, existingTrips, rulesConfig, activeBpStops, routes]);

  // Danh sách kết quả kiểm tra Bước 6: chỉ hiển thị các kiểm tra liên quan đến
  // tàu (phương tiện), thuyền viên, hàng hóa và giấy tờ liên quan đến thuyền
  const step6InspectionSummary = useMemo(() => {
    type Step6GroupKey = 'TAU' | 'THUYEN_VIEN' | 'HANG_HOA' | 'GIAY_TO_TAU';
    interface Step6CheckItem {
      code: string;
      groupKey: Step6GroupKey;
      groupTitle: string;
      title: string;
      status: 'PASSED' | 'WARNING' | 'FAILED';
      severity: 'BLOCKING' | 'WARNING' | 'INFO';
      message: string;
      details?: string;
      targetStep: number;
      targetLabel: string;
    }

    const items: Step6CheckItem[] = [];
    const findRule = (code: string) =>
      evaluation.results.find((r) => String(r.ruleCode).toUpperCase() === code);

    const paxCount = passengers.length;
    const crewCount = crewMembers.length;
    const totalPeople = paxCount + crewCount;
    const maxPax = selectedVessel?.maxPassengers ?? 0;
    const minCrew = selectedVessel?.minCrew ?? 2;
    const maxCargo = selectedVessel?.maxCargoTons ?? 0;

    // I. KIỂM TRA TÀU (PHƯƠNG TIỆN)
    const r1 = findRule('R1');
    const overPax = Boolean(selectedVessel && (paxCount > maxPax || totalPeople > maxPax + minCrew));
    if (!selectedVessel) {
      items.push({
        code: 'R1',
        groupKey: 'TAU',
        groupTitle: 'I. Kiểm tra phương tiện (Tàu)',
        title: 'Sức chở hành khách & định mức phương tiện',
        status: 'FAILED',
        severity: 'BLOCKING',
        message: 'Chưa xác định phương tiện VR-SB thực hiện chuyến đi.',
        targetStep: 1,
        targetLabel: 'Bước 1',
      });
    } else if (overPax) {
      items.push({
        code: 'R1',
        groupKey: 'TAU',
        groupTitle: 'I. Kiểm tra phương tiện (Tàu)',
        title: 'Sức chở hành khách & định mức phương tiện',
        status: 'FAILED',
        severity: 'BLOCKING',
        message: `Vượt sức chở tàu ${selectedVessel.name}: ${paxCount} hành khách (tổng ${totalPeople} người) vượt định mức tối đa ${maxPax} khách.`,
        details: 'Nghiêm cấm chở quá số người cho phép theo giấy chứng nhận an toàn kỹ thuật.',
        targetStep: 3,
        targetLabel: 'Bước 3',
      });
    } else {
      items.push({
        code: 'R1',
        groupKey: 'TAU',
        groupTitle: 'I. Kiểm tra phương tiện (Tàu)',
        title: 'Sức chở hành khách & định mức phương tiện',
        status: 'PASSED',
        severity: 'INFO',
        message: `Hợp lệ: ${paxCount}/${maxPax} hành khách (tổng ${totalPeople} người trên tàu ${selectedVessel.name}).`,
        details: r1 && r1.status === 'PASSED' ? r1.details : undefined,
        targetStep: 3,
        targetLabel: 'Bước 3',
      });
    }

    const lifeJacketsShort = actualLifeJackets < totalPeople;
    items.push({
      code: 'TB-TAU',
      groupKey: 'TAU',
      groupTitle: 'I. Kiểm tra phương tiện (Tàu)',
      title: 'Trang bị áo phao cứu sinh trên tàu',
      status: lifeJacketsShort ? 'FAILED' : 'PASSED',
      severity: lifeJacketsShort ? 'BLOCKING' : 'INFO',
      message: lifeJacketsShort
        ? `Thiếu áo phao cứu sinh: Hiện khai báo ${actualLifeJackets} cái, cần tối thiểu ${totalPeople} cái cho ${totalPeople} người trên tàu.`
        : `Đủ trang bị cứu sinh: ${actualLifeJackets} áo phao (yêu cầu tối thiểu ${totalPeople} cái cho ${paxCount} khách + ${crewCount} thuyền viên).`,
      targetStep: 4,
      targetLabel: 'Bước 4',
    });

    const r5 = findRule('R5');
    if (r5) {
      items.push({
        code: 'R5',
        groupKey: 'TAU',
        groupTitle: 'I. Kiểm tra phương tiện (Tàu)',
        title: r5.ruleName,
        status: r5.status,
        severity: r5.severity,
        message: r5.message,
        details: r5.details,
        targetStep: 1,
        targetLabel: 'Bước 1',
      });
    }

    // II. KIỂM TRA THUYỀN VIÊN
    const r3 = findRule('R3');
    if (r3) {
      items.push({
        code: 'R3',
        groupKey: 'THUYEN_VIEN',
        groupTitle: 'II. Kiểm tra thuyền viên',
        title: r3.ruleName,
        status: r3.status,
        severity: r3.severity,
        message: r3.message,
        details: r3.details,
        targetStep: 2,
        targetLabel: 'Bước 2',
      });
    }

    const r4 = findRule('R4');
    if (r4) {
      let r4Message = r4.message;
      if (r4.status === 'FAILED') {
        const tripMap = new Map<string, string>();
        const regex = /đang tham gia chuyến\s+([^\s(;.,]+)(?:\s*\(([^)]+)\))?/g;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(r4.message)) !== null) {
          const tripCode = match[1]?.trim();
          const vesselLabel = match[2]?.trim() || '';
          if (tripCode && !tripMap.has(tripCode)) {
            tripMap.set(tripCode, vesselLabel);
          }
        }
        const uniqueTrips = Array.from(tripMap.entries());
        if (uniqueTrips.length === 1) {
          const [code, vesselLabel] = uniqueTrips[0];
          r4Message = vesselLabel ? `Trùng chuyến: ${code} (${vesselLabel})` : `Trùng chuyến: ${code}`;
        } else if (uniqueTrips.length > 1) {
          const shownCodes = uniqueTrips.slice(0, 3).map(([code]) => code);
          const extraCount = uniqueTrips.length - shownCodes.length;
          r4Message =
            extraCount > 0
              ? `Trùng chuyến: ${shownCodes.join(', ')} (+${extraCount} chuyến khác)`
              : `Trùng chuyến: ${shownCodes.join(', ')}`;
        }
      }
      items.push({
        code: 'R4',
        groupKey: 'THUYEN_VIEN',
        groupTitle: 'II. Kiểm tra thuyền viên',
        title: 'Không trùng lịch xuất bến / hành trình của thuyền trưởng & thuyền viên',
        status: r4.status,
        severity: r4.severity,
        message: r4Message,
        details: undefined,
        targetStep: 2,
        targetLabel: 'Bước 2',
      });
    }

    if (missingOrExpiredCrewCerts.length > 0) {
      const detailList = missingOrExpiredCrewCerts
        .map((c) => `${c.fullName || c.positionTitle} (${c.reasonText})`)
        .join('; ');
      items.push({
        code: 'GT-TV',
        groupKey: 'THUYEN_VIEN',
        groupTitle: 'II. Kiểm tra thuyền viên',
        title: 'Tệp chứng chỉ chuyên môn thuyền viên trực ca',
        status: 'FAILED',
        severity: 'BLOCKING',
        message: `Còn ${missingOrExpiredCrewCerts.length}/${crewCount} thuyền viên chưa có tệp chứng chỉ hợp lệ hoặc chứng chỉ đã hết hạn.`,
        details: detailList,
        targetStep: 5,
        targetLabel: 'Bước 5',
      });
    } else {
      items.push({
        code: 'GT-TV',
        groupKey: 'THUYEN_VIEN',
        groupTitle: 'II. Kiểm tra thuyền viên',
        title: 'Tệp chứng chỉ chuyên môn thuyền viên trực ca',
        status: 'PASSED',
        severity: 'INFO',
        message: `Đầy đủ chứng chỉ chuyên môn hợp lệ cho toàn bộ ${crewCount} thuyền viên trực ca.`,
        targetStep: 5,
        targetLabel: 'Bước 5',
      });
    }

    // III. KIỂM TRA HÀNG HÓA
    const numericCargo = Number(cargoTons || 0);
    const overCargo = Boolean(selectedVessel && numericCargo > maxCargo);
    const missingCargoDesc = numericCargo > 0 && !cargoDescription.trim();
    if (overCargo) {
      items.push({
        code: 'HH-01',
        groupKey: 'HANG_HOA',
        groupTitle: 'III. Kiểm tra hàng hóa',
        title: 'Trọng tải & kê khai hàng hóa xếp trên tàu',
        status: 'FAILED',
        severity: 'BLOCKING',
        message: `Vượt trọng tải hàng hóa cho phép: Đang khai ${numericCargo} tấn, vượt mức tối đa ${maxCargo} tấn của tàu ${selectedVessel?.name || ''}.`,
        details: 'Cần giảm khối lượng hàng hóa về đúng giới hạn trọng tải an toàn tại Bước 4.',
        targetStep: 4,
        targetLabel: 'Bước 4',
      });
    } else if (missingCargoDesc) {
      items.push({
        code: 'HH-01',
        groupKey: 'HANG_HOA',
        groupTitle: 'III. Kiểm tra hàng hóa',
        title: 'Trọng tải & kê khai hàng hóa xếp trên tàu',
        status: 'WARNING',
        severity: 'WARNING',
        message: `Khối lượng hàng hóa ${numericCargo}/${maxCargo} tấn đạt định mức nhưng chưa nhập mô tả loại hàng hóa.`,
        details: 'Khuyến nghị ghi rõ loại hàng hóa xếp trên tàu tại Bước 4 để thuận tiện đối chiếu.',
        targetStep: 4,
        targetLabel: 'Bước 4',
      });
    } else {
      items.push({
        code: 'HH-01',
        groupKey: 'HANG_HOA',
        groupTitle: 'III. Kiểm tra hàng hóa',
        title: 'Trọng tải & kê khai hàng hóa xếp trên tàu',
        status: 'PASSED',
        severity: 'INFO',
        message:
          numericCargo > 0
            ? `Hợp lệ: ${numericCargo}/${maxCargo} tấn hàng hóa (${cargoDescription.trim()}).`
            : `Hợp lệ: Không chở hàng hóa (0/${maxCargo} tấn).`,
        targetStep: 4,
        targetLabel: 'Bước 4',
      });
    }

    // IV. KIỂM TRA GIẤY TỜ LIÊN QUAN ĐẾN THUYỀN
    const r2 = findRule('R2');
    if (r2) {
      items.push({
        code: 'R2',
        groupKey: 'GIAY_TO_TAU',
        groupTitle: 'IV. Kiểm tra giấy tờ liên quan đến thuyền',
        title: r2.ruleName,
        status: r2.status,
        severity: r2.severity,
        message: r2.message,
        details: r2.details,
        targetStep: 5,
        targetLabel: 'Bước 5',
      });
    }

    const r6 = findRule('R6');
    if (r6) {
      items.push({
        code: 'R6',
        groupKey: 'GIAY_TO_TAU',
        groupTitle: 'IV. Kiểm tra giấy tờ liên quan đến thuyền',
        title: r6.ruleName,
        status: r6.status,
        severity: r6.severity,
        message: r6.message,
        details: r6.details,
        targetStep: 5,
        targetLabel: 'Bước 5',
      });
    }

    const regDoc = activeUploadedDocuments.find((d) => d.category === 'REGISTRATION_CERT');
    const safetyDoc = activeUploadedDocuments.find((d) => d.category === 'TECH_SAFETY_CERT');
    const insuranceDoc = activeUploadedDocuments.find((d) => d.category === 'CIVIL_INSURANCE');
    const missingVesselDocNames: string[] = [];
    if (!regDoc) missingVesselDocNames.push('GCN Đăng ký phương tiện');
    if (!safetyDoc) missingVesselDocNames.push('GCN ATKT & BVMT (Đăng kiểm)');
    if (!insuranceDoc) missingVesselDocNames.push('Bảo hiểm TNDS');

    if (!regDoc || !safetyDoc) {
      items.push({
        code: 'GT-TAU',
        groupKey: 'GIAY_TO_TAU',
        groupTitle: 'IV. Kiểm tra giấy tờ liên quan đến thuyền',
        title: 'Hồ sơ giấy tờ phương tiện đính kèm',
        status: 'FAILED',
        severity: 'BLOCKING',
        message: `Chưa đính kèm đủ giấy tờ tàu bắt buộc: ${missingVesselDocNames.join(', ')}.`,
        details: 'Cần bổ sung hoặc đồng bộ giấy tờ tàu tại Bước 5 trước khi gửi hồ sơ.',
        targetStep: 5,
        targetLabel: 'Bước 5',
      });
    } else if (!insuranceDoc) {
      items.push({
        code: 'GT-TAU',
        groupKey: 'GIAY_TO_TAU',
        groupTitle: 'IV. Kiểm tra giấy tờ liên quan đến thuyền',
        title: 'Hồ sơ giấy tờ phương tiện đính kèm',
        status: 'WARNING',
        severity: 'WARNING',
        message: 'Đã đính kèm GCN Đăng ký và GCN ATKT & BVMT; chưa đính kèm tệp Bảo hiểm TNDS.',
        details: 'Khuyến nghị bổ sung bản chụp/PDF Bảo hiểm TNDS của tàu tại Bước 5.',
        targetStep: 5,
        targetLabel: 'Bước 5',
      });
    } else {
      items.push({
        code: 'GT-TAU',
        groupKey: 'GIAY_TO_TAU',
        groupTitle: 'IV. Kiểm tra giấy tờ liên quan đến thuyền',
        title: 'Hồ sơ giấy tờ phương tiện đính kèm',
        status: 'PASSED',
        severity: 'INFO',
        message: 'Đã đính kèm đầy đủ GCN Đăng ký phương tiện, GCN ATKT & BVMT (Đăng kiểm) và Bảo hiểm TNDS.',
        targetStep: 5,
        targetLabel: 'Bước 5',
      });
    }

    // Cảnh báo đối chiếu AI: tên chọn từ danh bạ vs tên trên giấy chứng nhận thuyền viên
    const aiCrewMismatches: string[] = [];
    crewMembers.forEach((cm, idx) => {
      const check = crewCertChecks[idx];
      const doc =
        check?.currentStep5Doc ||
        activeUploadedDocuments.find((d) =>
          doesDocMatchCrewMember(d, cm, check?.matchedCatalogCrew)
        );
      const aiVer = doc?.aiVerification || check?.reusableAttachment?.aiVerification;
      if (aiVer?.extractedHolderName) {
        const live = compareCrewCertificateName(aiVer.extractedHolderName, cm.fullName);
        if (live.status === 'MISMATCH') {
          aiCrewMismatches.push(
            `${cm.positionTitle} "${cm.fullName}" ≠ GCN ghi "${aiVer.extractedHolderName}"`
          );
        }
      }
    });
    if (aiCrewMismatches.length > 0) {
      items.push({
        code: 'AI-TV',
        groupKey: 'THUYEN_VIEN',
        groupTitle: 'II. Kiểm tra thuyền viên',
        title: 'Đối chiếu AI: Tên trên GCN thuyền viên',
        status: 'WARNING',
        severity: 'WARNING',
        message: `Lệch danh bạ (${aiCrewMismatches.length}): ${aiCrewMismatches.join('; ')}.`,
        details: 'Vui lòng đối chiếu bản gốc ở Bước 2 hoặc Bước 5 (không chặn nộp).',
        targetStep: 2,
        targetLabel: 'Bước 2',
      });
    }

    // Cảnh báo đối chiếu AI: giấy tờ phương tiện lệch tên tàu / số đăng ký
    const aiVesselMismatches = activeUploadedDocuments.filter(
      (d) =>
        d.category !== 'CREW_CERTIFICATE' &&
        d.aiVerification?.nameMatchStatus === 'MISMATCH'
    );
    if (aiVesselMismatches.length > 0) {
      const vesselDiffList = aiVesselMismatches.map((d) => {
        const v = d.aiVerification;
        if (v?.extractedVesselName || v?.extractedVesselRegNumber) {
          return `${d.categoryName}: Ảnh ghi "${v.extractedVesselName || '—'}" (${v.extractedVesselRegNumber || '—'}) ≠ Danh bạ "${selectedVessel?.name || ''}" (${selectedVessel?.regNumber || ''})`;
        }
        return `${d.categoryName}: ${v?.comparisonNote || ''}`;
      });
      items.push({
        code: 'AI-GT',
        groupKey: 'GIAY_TO_TAU',
        groupTitle: 'IV. Kiểm tra giấy tờ liên quan đến thuyền',
        title: 'Đối chiếu AI: Giấy tờ phương tiện',
        status: 'WARNING',
        severity: 'WARNING',
        message: `Lệch danh bạ tàu (${aiVesselMismatches.length}): ${vesselDiffList.join('; ')}.`,
        details: 'Vui lòng đối chiếu bản gốc ở Bước 5 (không chặn nộp).',
        targetStep: 5,
        targetLabel: 'Bước 5',
      });
    }

    // Chặn nộp hồ sơ nếu có tệp tải lên thất bại hoặc tệp không còn trên máy chủ (404)
    // Chỉ kiểm tra đúng bộ tài liệu hiệu lực đang hiển thị ở Bước 5 (activeUploadedDocuments)
    const docsMissingOnServer = activeUploadedDocuments.filter((d) => isDocMissingOnServer(d));
    const docsFailedServerUpload = activeUploadedDocuments.filter(
      (d) => !isDocMissingOnServer(d) && isDocServerUploadFailed(d)
    );
    if (docsMissingOnServer.length > 0 || docsFailedServerUpload.length > 0) {
      const problemNames = [...docsMissingOnServer, ...docsFailedServerUpload]
        .map((d) => d.fileName || d.categoryName)
        .filter((v, idx, arr) => arr.indexOf(v) === idx)
        .join(', ');
      const onlyCrewMissingForCaptain =
        isCaptain &&
        docsMissingOnServer.length > 0 &&
        docsFailedServerUpload.length === 0 &&
        docsMissingOnServer.every((d) => d.category === 'CREW_CERTIFICATE');
      items.push({
        code: 'FILE-SRV',
        groupKey: 'GIAY_TO_TAU',
        groupTitle: 'IV. Kiểm tra giấy tờ liên quan đến thuyền',
        title: 'Đồng bộ tệp giấy tờ đính kèm lên máy chủ',
        status: 'FAILED',
        severity: 'BLOCKING',
        message:
          docsMissingOnServer.length > 0
            ? `${FILE_NOT_FOUND_ON_SERVER_MESSAGE} (${docsMissingOnServer.length} tệp).`
            : `Có ${docsFailedServerUpload.length} tệp chưa lưu được lên máy chủ. Vui lòng thử lưu lại hoặc tải lại ở Bước 5 trước khi nộp hồ sơ.`,
        details: problemNames,
        targetStep: onlyCrewMissingForCaptain ? 2 : 5,
        targetLabel: onlyCrewMissingForCaptain ? 'Bước 2' : 'Bước 5',
      });
    }

    const passedCount = items.filter((i) => i.status === 'PASSED').length;
    const warningCount = items.filter((i) => i.status === 'WARNING').length;
    const blockingCount = items.filter((i) => i.status === 'FAILED').length;

    return {
      items,
      totalCount: items.length,
      passedCount,
      warningCount,
      blockingCount,
      hasBlockingFailure: blockingCount > 0,
      hasWarning: warningCount > 0,
    };
  }, [
    evaluation.results,
    selectedVessel,
    passengers.length,
    crewMembers,
    crewCertChecks,
    actualLifeJackets,
    cargoTons,
    cargoDescription,
    activeUploadedDocuments,
    missingOrExpiredCrewCerts,
  ]);

  // ==========================================
  // THAO TÁC HÀNH KHÁCH
  // ==========================================
  const openAddPassengerModal = () => {
    setPaxFormError('');
    setSessionAddedPax([]);
    setShowAddPaxForm(true);
    setTimeout(() => {
      newPaxNameInputRef.current?.focus();
    }, 50);
  };

  const closeAddPassengerModal = () => {
    setShowAddPaxForm(false);
    setPaxFormError('');
    setSessionAddedPax([]);
  };

  useEffect(() => {
    if (!showAddPaxForm) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeAddPassengerModal();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showAddPaxForm]);

  const handleAddPassenger = (keepOpen: boolean = false) => {
    if (!newPaxName.trim()) {
      setPaxFormError('Vui lòng nhập họ và tên hành khách.');
      newPaxNameInputRef.current?.focus();
      return;
    }
    const parsedBirth = parseBirthValue(newPaxBirthDate.trim(), newPaxBirthDate.trim());
    if (newPaxBirthDate.trim() && (parsedBirth.birthYear < 1900 || parsedBirth.birthYear > 2026)) {
      setPaxFormError('Năm sinh / ngày sinh không hợp lệ (VD: 10/10/1980 hoặc 1980).');
      return;
    }
    const natValue = newPaxIsForeigner
      ? newPaxNationality.trim() || 'Nước ngoài'
      : newPaxNationality.trim() || 'Việt Nam';
    const trimmedId = newPaxIdNumber.trim();
    const newPax: Passenger = {
      id: `PAX-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      fullName: newPaxName.trim(),
      birthYear: parsedBirth.birthYear || 0,
      birthDate: parsedBirth.birthDate || undefined,
      gender: newPaxGender,
      phone: newPaxPhone.trim(),
      idNumber: trimmedId,
      isForeigner: newPaxIsForeigner,
      passportNumber: newPaxIsForeigner && trimmedId ? trimmedId : undefined,
      nationality: natValue,
      address: newPaxAddress.trim(),
      notes: newPaxNotes.trim() || undefined,
    };

    setPassengers((prev) => [...prev, newPax]);
    setNewPaxName('');
    setNewPaxBirthDate('');
    setNewPaxPhone('');
    setNewPaxIdNumber('');
    setNewPaxAddress('');
    setNewPaxNationality('');
    setNewPaxNotes('');
    setPaxFormError('');

    if (keepOpen) {
      setSessionAddedPax((prev) => [newPax, ...prev]);
      setTimeout(() => {
        newPaxNameInputRef.current?.focus();
      }, 40);
    } else {
      closeAddPassengerModal();
      showToast('success', `Đã thêm hành khách ${newPax.fullName} vào danh sách.`);
    }
  };

  const handleRemovePassenger = (id: string) => {
    setPassengers((prev) => prev.filter((p) => p.id !== id));
    setSessionAddedPax((prev) => prev.filter((p) => p.id !== id));
  };

  const handleInsertFrequentPassengers = () => {
    const frequent = repository.getFrequentPassengers();
    if (frequent.length === 0) {
      showToast('info', 'Chưa có hành khách quen nào được lưu trên máy.');
      return;
    }
    const maxCapacity = selectedVessel?.maxPassengers || 10;
    const needed = Math.max(0, maxCapacity - passengers.length);
    if (needed === 0) {
      showToast('info', `Đã đủ ${passengers.length} hành khách (đạt sức chở ${maxCapacity} người).`);
      return;
    }
    const toAdd = frequent.slice(0, needed);
    setPassengers([...passengers, ...toAdd]);
    showToast('success', `Đã chèn thêm ${toAdd.length} hành khách quen vào danh sách!`);
  };

  const handleDownloadExcelTemplate = () => {
    downloadPassengerExcelTemplate();
  };

  const handleImportExcel = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (evt) => {
      try {
        const buffer = evt.target?.result;
        if (!(buffer instanceof ArrayBuffer)) {
          showToast('error', 'Không thể đọc dữ liệu tệp Excel. Vui lòng thử lại.');
          return;
        }
        const { passengers: imported, skippedRows } = parsePassengerExcelBuffer(buffer);

        if (imported.length === 0) {
          showToast(
            'error',
            'Không tìm thấy dòng hành khách hợp lệ. Vui lòng dùng đúng mẫu: TT | HỌ VÀ TÊN | Năm sinh | Địa chỉ | Quốc Tịch | CCCD/Hộ chiếu.'
          );
          return;
        }

        setPassengers(imported);
        const skipNote = skippedRows > 0 ? ` (bỏ qua ${skippedRows} dòng không phải hành khách)` : '';
        showToast('success', `Đã nhập thành công ${imported.length} hành khách từ tệp Excel${skipNote}!`);
      } catch {
        showToast(
          'error',
          'Lỗi đọc tệp Excel. Vui lòng tải file mẫu DANH SÁCH KHÁCH HÀNG để kiểm tra định dạng cột.'
        );
      }
    };
    reader.readAsArrayBuffer(file);
    if (e.target) e.target.value = '';
  };

  // ==========================================
  // THAO TÁC GIẤY TỜ ĐÍNH KÈM (BƯỚC 5)
  // ==========================================
  const categoryNamesMap: Record<UploadedDocument['category'], string> = {
    REGISTRATION_CERT: 'Giấy chứng nhận đăng ký phương tiện',
    TECH_SAFETY_CERT: 'Giấy CN an toàn kỹ thuật và BVMT',
    CREW_CERTIFICATE: 'Chứng chỉ chuyên môn thuyền viên',
    FEE_RECEIPT: 'Giấy tờ / Biên lai nộp phí, lệ phí cảng vụ',
    CIVIL_INSURANCE: 'Giấy chứng nhận bảo hiểm trách nhiệm dân sự',
    OTHER: 'Giấy tờ, biên bản khác',
  };

  const hasAnalyzableDocFile = (doc?: UploadedDocument): boolean => {
    if (!doc) return false;
    const hasLocalSource = Boolean(
      doc.storageKey || (doc.previewUrl && doc.previewUrl.startsWith('data:'))
    );
    const hasReachableServerSource = Boolean(
      doc.serverUrl && !fileStorageService.isServerUrlKnownMissing(doc.serverUrl)
    );
    return hasLocalSource || hasReachableServerSource;
  };

  const getLiveCrewAiEvaluation = (
    cm: { fullName: string },
    doc?: UploadedDocument
  ): {
    verification: AiDocumentVerification;
    liveStatus: AiDocumentVerification['nameMatchStatus'];
    liveNote: string;
  } | null => {
    const ver = doc?.aiVerification;
    if (!ver) return null;
    if (ver.extractedHolderName) {
      const live = compareCrewCertificateName(ver.extractedHolderName, cm.fullName);
      return {
        verification: ver,
        liveStatus: live.status,
        liveNote: live.note,
      };
    }
    return {
      verification: ver,
      liveStatus: ver.nameMatchStatus,
      liveNote: ver.comparisonNote,
    };
  };

  const applyExtractedHolderNameToCrew = (crewId: string, extractedHolderName: string) => {
    const cleanName = extractedHolderName.trim();
    if (!cleanName) return;
    const matchedCatalog = crewCatalog.find(
      (c) => compareCrewCertificateName(cleanName, c.fullName).status === 'MATCH'
    );
    setCrewMembers((prev) =>
      prev.map((cm) =>
        cm.crewId === crewId
          ? {
              ...cm,
              fullName: matchedCatalog ? matchedCatalog.fullName : cleanName,
              ...(matchedCatalog
                ? {
                    passportNumber: matchedCatalog.citizenId || cm.passportNumber,
                    nationality: matchedCatalog.nationality || cm.nationality,
                  }
                : {}),
            }
          : cm
      )
    );
  };

  const getActiveDraftTripNumber = () =>
    existingTrip?.tripNumber ||
    stableNewTripNumberRef.current ||
    currentDraftTrip.tripNumber ||
    `HS-${new Date().getFullYear()}-${String(existingTrips.length + 1).padStart(4, '0')}`;

  const markDocServerMissingInState = (docId?: string, serverUrl?: string) => {
    if (serverUrl) {
      fileStorageService.markServerUrlMissing(serverUrl);
    }
    setUploadedDocuments((prev) =>
      prev.map((d) => {
        const matched = (docId && d.id === docId) || (serverUrl && d.serverUrl === serverUrl);
        if (!matched) return d;
        return {
          ...d,
          serverUploadStatus: 'MISSING_ON_SERVER',
          serverUploadError: FILE_NOT_FOUND_ON_SERVER_MESSAGE,
        };
      })
    );
  };

  // Khi dùng lại giấy tờ từ hồ sơ khác, sao chép tệp vật lý sang thư mục của hồ sơ hiện tại
  const syncReusedDocsIntoCurrentTripFolder = async (
    docsToSync: UploadedDocument[],
    options?: { silent?: boolean }
  ) => {
    const draftTripNumber = getActiveDraftTripNumber();
    const needsAction = docsToSync.some((d) => {
      if (d.serverUrl && !dossierArchiveService.isServerUrlOwnedByTrip(d.serverUrl, draftTripNumber)) {
        return true;
      }
      if (!d.serverUrl && (d.storageKey || (d.previewUrl && d.previewUrl.startsWith('data:')))) {
        return true;
      }
      return false;
    });
    if (!needsAction) return;

    setIsSyncingReusedDocs(true);
    try {
      const result = await dossierArchiveService.ensureTripDocumentsOwnedOnServer(
        draftTripNumber,
        docsToSync,
        currentUser.fullName
      );

      const updatedById = new Map(result.updatedDocs.map((d) => [d.id, d]));
      setUploadedDocuments((prev) =>
        deduplicateAndCleanTripDocs(
          prev.map((d) => {
            const updated = updatedById.get(d.id);
            return updated ? { ...d, ...updated } : d;
          }),
          crewMembers,
          crewCatalog,
          draftTripNumber
        )
      );

      if (!options?.silent) {
        if (result.missingOnServerDocs.length > 0) {
          const names = result.missingOnServerDocs.map((d) => d.fileName || d.categoryName).join(', ');
          showToast('error', `${FILE_NOT_FOUND_ON_SERVER_MESSAGE} (${names})`);
        } else if (result.failedDocs.length > 0) {
          const names = result.failedDocs.map((d) => d.fileName || d.categoryName).join(', ');
          showToast(
            'error',
            `Không thể sao chép/lưu ${result.failedDocs.length} tệp vào thư mục hồ sơ ${draftTripNumber}: ${names}`
          );
        }
      }
    } catch (err: any) {
      if (!options?.silent) {
        showToast(
          'error',
          err?.message || `Không thể sao chép giấy tờ dùng lại sang thư mục hồ sơ ${draftTripNumber}.`
        );
      }
    } finally {
      setIsSyncingReusedDocs(false);
    }
  };

  // Khi mở Bước 5, tự động sao chép các tệp đang trỏ sang hồ sơ khác về thư mục hồ sơ hiện tại
  useEffect(() => {
    if (currentStep !== 5 || activeUploadedDocuments.length === 0) return;
    const draftTripNumber = getActiveDraftTripNumber();
    const pendingCrossTripDocs = activeUploadedDocuments.filter((d) => {
      if (!d.serverUrl) return false;
      if (d.serverUploadStatus === 'MISSING_ON_SERVER') return false;
      if (fileStorageService.isServerUrlKnownMissing(d.serverUrl)) return false;
      if (dossierArchiveService.isServerUrlOwnedByTrip(d.serverUrl, draftTripNumber)) return false;
      const key = `${draftTripNumber}::${d.id}::${d.serverUrl}`;
      return !copiedCrossTripUrlsRef.current.has(key);
    });
    if (pendingCrossTripDocs.length === 0) return;

    for (const d of pendingCrossTripDocs) {
      copiedCrossTripUrlsRef.current.add(`${draftTripNumber}::${d.id}::${d.serverUrl}`);
    }
    void syncReusedDocsIntoCurrentTripFolder(pendingCrossTripDocs, { silent: false });
  }, [currentStep, activeUploadedDocuments]);

  const retryUploadDocToServer = async (docId: string) => {
    const targetDoc = uploadedDocuments.find((d) => d.id === docId);
    if (!targetDoc) return;

    const draftTripNumber = getActiveDraftTripNumber();
    setRetryingServerDocId(docId);
    try {
      const result = await dossierArchiveService.ensureTripDocumentsOwnedOnServer(
        draftTripNumber,
        [targetDoc],
        currentUser.fullName
      );
      const updated = result.updatedDocs[0];
      if (updated) {
        setUploadedDocuments((prev) =>
          prev.map((d) => (d.id === docId ? { ...d, ...updated } : d))
        );
      }
      if (result.missingOnServerDocs.length > 0) {
        showToast('error', `${targetDoc.fileName}: ${FILE_NOT_FOUND_ON_SERVER_MESSAGE}`);
      } else if (result.failedDocs.length > 0) {
        showToast(
          'error',
          `Lưu tệp "${targetDoc.fileName}" lên máy chủ thất bại: ${result.failedDocs[0].serverUploadError || 'Không thể kết nối máy chủ.'}`
        );
      } else {
        showToast('success', `Đã lưu tệp "${targetDoc.fileName}" lên máy chủ hồ sơ ${draftTripNumber}.`);
      }
    } catch (err: any) {
      showToast('error', err?.message || `Không thể lưu tệp "${targetDoc.fileName}" lên máy chủ.`);
    } finally {
      setRetryingServerDocId(null);
    }
  };

  const analyzeCrewCertificateWithAi = async (
    crewId: string,
    options?: {
      file?: File;
      docOverride?: UploadedDocument;
      silentToast?: boolean;
      onRetryWait?: (info: {
        attempt: number;
        maxRetries: number;
        waitSeconds: number;
        message: string;
      }) => void;
    }
  ): Promise<AiDocumentVerification | null> => {
    const tripCrew = crewMembers.find((cm) => cm.crewId === crewId);
    const certCheck = crewCertChecks.find((c) => c.crewId === crewId);
    const targetDoc =
      options?.docOverride ||
      (tripCrew ? resolveCrewCertDoc(tripCrew, certCheck) : certCheck?.currentStep5Doc);

    if (!options?.file && !hasAnalyzableDocFile(targetDoc)) {
      if (
        targetDoc?.serverUrl &&
        fileStorageService.isServerUrlKnownMissing(targetDoc.serverUrl)
      ) {
        markDocServerMissingInState(targetDoc.id, targetDoc.serverUrl);
        if (!options?.silentToast) {
          showToast('error', `${targetDoc.fileName}: ${FILE_NOT_FOUND_ON_SERVER_MESSAGE}`);
        }
      }
      return null;
    }

    const uploadedToServer = isDocUploadedToServer(targetDoc);
    if (uploadedToServer) {
      setCrewAiPending(crewId, true);
      setDocAiPending(targetDoc?.id, true);
    }

    try {
      const verification = await GeminiService.analyzeCertificateDocument({
        mode: 'CREW_CERTIFICATE',
        file: options?.file,
        document: targetDoc,
        expectedFullName: tripCrew?.fullName || '',
        expectedPositionTitle: tripCrew?.positionTitle || '',
        skipAuditLog: Boolean(options?.silentToast),
        onRetryWait: options?.onRetryWait,
      });

      const resolvedExpire =
        verification.extractedExpireDate ||
        (verification.isIndefinite && (!tripCrew?.certExpireDate || tripCrew.certExpireDate < todayIso)
          ? '2099-12-31'
          : '');

      const nextValidUntil = verification.isIndefinite
        ? 'Không thời hạn'
        : verification.extractedExpireDate
        ? formatDate(verification.extractedExpireDate)
        : verification.validityText || targetDoc?.validUntil;

      // 1. Tự động bóc tách và điền Số GCNKNCM & Hạn bằng vào dòng thuyền viên
      let updatedCrewSnapshot: typeof crewMembers = crewMembers;
      setCrewMembers((prev) => {
        const nextList = prev.map((cm) => {
          if (cm.crewId !== crewId) return cm;
          return {
            ...cm,
            certNumber: verification.extractedCertNumber || cm.certNumber,
            certExpireDate: resolvedExpire || cm.certExpireDate,
            isTemporary: false,
          };
        });
        updatedCrewSnapshot = nextList;
        return nextList;
      });

      // 2. Lưu kết quả AI vào UploadedDocument
      let updatedDocsSnapshot: UploadedDocument[] = uploadedDocuments;
      setUploadedDocuments((prev) => {
        const existingIdx = prev.findIndex(
          (d) =>
            d.category === 'CREW_CERTIFICATE' &&
            (d.crewId === crewId || (targetDoc?.id && d.id === targetDoc.id))
        );
        if (existingIdx >= 0) {
          const nextDocs = prev.map((d, i) =>
            i === existingIdx
              ? {
                  ...d,
                  validUntil: nextValidUntil,
                  aiVerification: verification,
                }
              : d
          );
          updatedDocsSnapshot = nextDocs;
          return nextDocs;
        }
        if (targetDoc) {
          const clonedDoc: UploadedDocument = {
            ...targetDoc,
            crewId,
            validUntil: nextValidUntil,
            aiVerification: verification,
          };
          const nextDocs = [...prev, clonedDoc];
          updatedDocsSnapshot = nextDocs;
          return nextDocs;
        }
        return prev;
      });

      // Đồng bộ về danh mục hệ thống (không ghi đè tệp nếu AI phát hiện lệch tên)
      syncTripCrewAndCertificatesToSystem(
        updatedCrewSnapshot,
        selectedVesselId,
        updatedDocsSnapshot,
        currentUser
      );

      // Cảnh báo ngắn gọn khi AI nhận dạng tên trên GCN lệch so với danh bạ
      if (!options?.silentToast && verification.nameMatchStatus === 'MISMATCH') {
        showToast(
          'warning',
          `Lệch danh bạ: Ảnh ghi "${verification.extractedHolderName || '—'}" ≠ Danh bạ "${tripCrew?.fullName || '—'}".`
        );
      }

      return verification;
    } catch (err: any) {
      if (err?.isNotFoundOnServer) {
        markDocServerMissingInState(targetDoc?.id, targetDoc?.serverUrl);
        if (!options?.silentToast) {
          showToast(
            'error',
            `${targetDoc?.fileName || 'Chứng chỉ thuyền viên'}: ${FILE_NOT_FOUND_ON_SERVER_MESSAGE}`
          );
        }
      } else if (!options?.silentToast && err?.message) {
        showToast('error', `Kiểm tra AI chứng chỉ thất bại: ${err.message}`);
      }
      return null;
    } finally {
      setCrewAiPending(crewId, false);
      setDocAiPending(targetDoc?.id, false);
    }
  };

  const analyzeVesselDocumentWithAi = async (
    doc: UploadedDocument,
    options?: {
      file?: File;
      silentToast?: boolean;
      onRetryWait?: (info: {
        attempt: number;
        maxRetries: number;
        waitSeconds: number;
        message: string;
      }) => void;
    }
  ): Promise<AiDocumentVerification | null> => {
    if (!options?.file && !hasAnalyzableDocFile(doc)) {
      if (doc.serverUrl && fileStorageService.isServerUrlKnownMissing(doc.serverUrl)) {
        markDocServerMissingInState(doc.id, doc.serverUrl);
        if (!options?.silentToast) {
          showToast('error', `${doc.fileName}: ${FILE_NOT_FOUND_ON_SERVER_MESSAGE}`);
        }
      }
      return null;
    }

    const uploadedToServer = isDocUploadedToServer(doc);
    if (uploadedToServer) {
      setDocAiPending(doc.id, true);
    }

    try {
      const verification = await GeminiService.analyzeCertificateDocument({
        mode: 'VESSEL_DOCUMENT',
        file: options?.file,
        document: doc,
        expectedVesselName: selectedVessel?.name || '',
        expectedVesselRegNumber: selectedVessel?.regNumber || '',
        documentCategory: doc.categoryName,
        skipAuditLog: Boolean(options?.silentToast),
        onRetryWait: options?.onRetryWait,
      });

      const nextValidUntil = verification.isIndefinite
        ? 'Hiệu lực lâu dài'
        : verification.extractedExpireDate
        ? formatDate(verification.extractedExpireDate)
        : verification.validityText || doc.validUntil;

      setUploadedDocuments((prev) =>
        prev.map((d) =>
          d.id === doc.id
            ? {
                ...d,
                validUntil: nextValidUntil,
                aiVerification: verification,
              }
            : d
        )
      );

      // Tự động cập nhật thời hạn vào hồ sơ phương tiện nếu thực sự thay đổi và tên/số ĐK không lệch
      if (
        selectedVessel &&
        verification.extractedExpireDate &&
        verification.nameMatchStatus !== 'MISMATCH'
      ) {
        if (
          doc.category === 'TECH_SAFETY_CERT' &&
          (selectedVessel.registryExpireDate !== verification.extractedExpireDate ||
            selectedVessel.techSafetyExpireDate !== verification.extractedExpireDate)
        ) {
          repository.saveVessel({
            ...selectedVessel,
            registryExpireDate: verification.extractedExpireDate,
            techSafetyExpireDate: verification.extractedExpireDate,
          });
        } else if (
          doc.category === 'CIVIL_INSURANCE' &&
          selectedVessel.civilInsuranceExpireDate !== verification.extractedExpireDate
        ) {
          repository.saveVessel({
            ...selectedVessel,
            civilInsuranceExpireDate: verification.extractedExpireDate,
          });
        }
      }

      if (
        doc.category === 'FEE_RECEIPT' &&
        verification.extractedCertNumber &&
        !feeTransactionCode.trim()
      ) {
        setFeeTransactionCode(verification.extractedCertNumber);
      }

      // Cảnh báo ngắn gọn khi AI nhận dạng thông tin tàu trên giấy tờ lệch so với danh bạ
      if (!options?.silentToast && verification.nameMatchStatus === 'MISMATCH') {
        const vesselDiff =
          verification.extractedVesselName || verification.extractedVesselRegNumber
            ? `Ảnh ghi "${verification.extractedVesselName || '—'}" (${verification.extractedVesselRegNumber || '—'}) ≠ Danh bạ "${selectedVessel?.name || '—'}" (${selectedVessel?.regNumber || '—'})`
            : verification.comparisonNote;
        showToast('warning', `Lệch danh bạ (${doc.categoryName}): ${vesselDiff}.`);
      }

      return verification;
    } catch (err: any) {
      if (err?.isNotFoundOnServer) {
        markDocServerMissingInState(doc.id, doc.serverUrl);
        if (!options?.silentToast) {
          showToast('error', `${doc.fileName}: ${FILE_NOT_FOUND_ON_SERVER_MESSAGE}`);
        }
      } else if (!options?.silentToast && err?.message) {
        showToast('error', `Kiểm tra AI "${doc.categoryName}" thất bại: ${err.message}`);
      }
      return null;
    } finally {
      setDocAiPending(doc.id, false);
    }
  };

  // Kiểm tra AI lần lượt từng giấy tờ ở Bước 5, có khoảng chờ giữa các lượt và tự thử lại khi gặp 429
  const handleRunSequentialStep5AiCheck = async () => {
    if (batchAiProgress?.running) {
      batchAiCancelRef.current = true;
      return;
    }

    type QueueItem =
      | { kind: 'VESSEL'; doc: UploadedDocument; label: string }
      | { kind: 'CREW'; crewId: string; doc: UploadedDocument; label: string };

    const queue: QueueItem[] = [];
    const vesselCategories: UploadedDocument['category'][] = [
      'REGISTRATION_CERT',
      'TECH_SAFETY_CERT',
      'CIVIL_INSURANCE',
      'FEE_RECEIPT',
    ];
    for (const cat of vesselCategories) {
      const docsInCat = activeUploadedDocuments.filter((d) => d.category === cat);
      for (const doc of docsInCat) {
        if (!isDocMissingOnServer(doc) && (doc.storageKey || (doc.previewUrl && doc.previewUrl.startsWith('data:')) || doc.serverUrl)) {
          queue.push({ kind: 'VESSEL', doc, label: doc.categoryName || doc.fileName });
        }
      }
    }
    for (const check of crewCertChecks) {
      const memberRow = crewMembers.find((c) => c.crewId === check.crewId);
      const linkedDoc = memberRow ? resolveCrewCertDoc(memberRow, check) : check.currentStep5Doc;
      if (
        linkedDoc &&
        (linkedDoc.storageKey ||
          (linkedDoc.previewUrl && linkedDoc.previewUrl.startsWith('data:')) ||
          linkedDoc.serverUrl)
      ) {
        queue.push({
          kind: 'CREW',
          crewId: check.crewId,
          doc: linkedDoc,
          label: `Chứng chỉ ${check.positionTitle}: ${check.fullName || linkedDoc.fileName}`,
        });
      }
    }

    if (queue.length === 0) {
      showToast('info', 'Chưa có tệp ảnh/PDF nào ở Bước 5 để kiểm tra AI.');
      return;
    }

    batchAiCancelRef.current = false;
    let checkedCount = 0;
    let mismatchCount = 0;
    let missing404Count = 0;

    setBatchAiProgress({
      running: true,
      current: 0,
      total: queue.length,
      label: queue[0].label,
    });

    try {
      for (let i = 0; i < queue.length; i++) {
        if (batchAiCancelRef.current) break;
        const item = queue[i];
        setBatchAiProgress({
          running: true,
          current: i + 1,
          total: queue.length,
          label: item.label,
          retryNotice: undefined,
        });

        const onRetryWait = (info: {
          attempt: number;
          maxRetries: number;
          waitSeconds: number;
          message: string;
        }) => {
          setBatchAiProgress({
            running: true,
            current: i + 1,
            total: queue.length,
            label: item.label,
            retryNotice:
              info.message ||
              `Gemini đang giới hạn tốc độ (429) — tự chờ ${info.waitSeconds} giây rồi thử lại lần ${info.attempt}/${info.maxRetries}...`,
          });
        };

        const beforeMissing = Boolean(
          item.doc.serverUrl && fileStorageService.isServerUrlKnownMissing(item.doc.serverUrl)
        );
        const ver =
          item.kind === 'CREW'
            ? await analyzeCrewCertificateWithAi(item.crewId, {
                docOverride: item.doc,
                silentToast: true,
                onRetryWait,
              })
            : await analyzeVesselDocumentWithAi(item.doc, {
                silentToast: true,
                onRetryWait,
              });

        if (ver) {
          checkedCount += 1;
          if (ver.nameMatchStatus === 'MISMATCH') {
            mismatchCount += 1;
          }
        } else if (
          beforeMissing ||
          (item.doc.serverUrl && fileStorageService.isServerUrlKnownMissing(item.doc.serverUrl))
        ) {
          missing404Count += 1;
        }

        // Nghỉ 1.5 giây giữa mỗi giấy tờ để tránh bắn dồn dập gây 429
        if (i < queue.length - 1 && !batchAiCancelRef.current) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }

      if (batchAiCancelRef.current) {
        showToast('info', `Đã dừng kiểm tra AI (hoàn thành ${checkedCount}/${queue.length} giấy tờ).`);
      } else if (missing404Count > 0) {
        showToast(
          'error',
          `Hoàn tất kiểm tra AI: ${checkedCount}/${queue.length} giấy tờ hợp lệ; có ${missing404Count} tệp không còn trên máy chủ – vui lòng tải lại.`
        );
      } else if (mismatchCount > 0) {
        showToast(
          'warning',
          `Hoàn tất AI (${checkedCount}/${queue.length}): có ${mismatchCount} mục lệch danh bạ.`
        );
      } else {
        showToast(
          'success',
          `Đã kiểm tra AI lần lượt ${checkedCount}/${queue.length} giấy tờ thành công.`
        );
      }
    } finally {
      setBatchAiProgress(null);
      batchAiCancelRef.current = false;
    }
  };

  // AI chỉ tự động bóc tách khi người dùng tải lên tệp ảnh/PDF mới để tránh gọi lặp 429 và tránh tải lại các tệp cũ không còn trên máy chủ.

  const uploadCrewCertificateForMember = async (crewId: string, file: File) => {
    const saved = await fileStorageService.saveUploadedFile(file, `crew_step5_${crewId}`);
    const tripCrew = crewMembers.find((cm) => cm.crewId === crewId);
    const catalogCrew =
      repository.getCrewById(crewId) || crewCatalog.find((c) => c.id === crewId);

    const effectiveExpire =
      tripCrew?.certExpireDate && tripCrew.certExpireDate >= todayIso
        ? tripCrew.certExpireDate
        : catalogCrew?.certExpireDate && catalogCrew.certExpireDate >= todayIso
        ? catalogCrew.certExpireDate
        : tripCrew?.certExpireDate || catalogCrew?.certExpireDate || '';

    const noteText =
      docNoteInput.trim() ||
      `Chứng chỉ ${tripCrew?.positionTitle || catalogCrew?.positionTitle || 'thuyền viên'}: ${
        tripCrew?.fullName || catalogCrew?.fullName || ''
      } (${tripCrew?.certNumber || catalogCrew?.certNumber || ''})`;

    const docId = `DOC-${Date.now()}`;
    const draftTripNumber = getActiveDraftTripNumber();
    let serverMeta: {
      serverUrl?: string;
      serverPath?: string;
      serverStoredName?: string;
      serverUploadStatus: 'UPLOADED' | 'FAILED';
      serverUploadError?: string;
    } = { serverUploadStatus: 'UPLOADED' };
    try {
      const srv = await dossierArchiveService.uploadDataUrlToDossier(draftTripNumber, 'giay-to', {
        fileName: saved.fileName,
        dataUrlOrBase64: saved.optimizedDataUrl,
        mimeType: saved.mimeType,
        category: 'CREW_CERTIFICATE',
        categoryName: `Chứng chỉ ${tripCrew?.positionTitle || 'thuyền viên'}`,
        docId,
        note: noteText,
        uploadedByName: currentUser.fullName,
      });
      serverMeta = {
        serverUrl: srv.downloadUrl,
        serverPath: srv.relativePath,
        serverStoredName: srv.storedFileName,
        serverUploadStatus: 'UPLOADED',
        serverUploadError: undefined,
      };
      if (saved.wasEnhanced) {
        showToast(
          'success',
          `Đã làm rõ & nén ảnh "${saved.fileName}" (${saved.originalFileSize} → ${saved.fileSize}) và lưu vào thư mục hồ sơ ${draftTripNumber}.`
        );
      }
    } catch (uploadErr: any) {
      const errMsg =
        uploadErr instanceof Error && uploadErr.message
          ? uploadErr.message
          : 'Không thể kết nối máy chủ lưu trữ hồ sơ.';
      serverMeta = {
        serverUploadStatus: 'FAILED',
        serverUploadError: errMsg,
      };
      showToast(
        'error',
        `Lưu tệp "${saved.fileName}" lên máy chủ thất bại: ${errMsg}. Bạn cần lưu lại lên máy chủ thành công trước khi nộp hồ sơ.`
      );
    }

    const newDoc: UploadedDocument = {
      id: docId,
      category: 'CREW_CERTIFICATE',
      categoryName: `Chứng chỉ ${tripCrew?.positionTitle || 'thuyền viên'}`,
      fileName: saved.fileName,
      fileType: saved.fileType,
      fileSize: saved.fileSize,
      uploadedAt: saved.uploadedAt,
      previewUrl: undefined,
      storageKey: saved.storageKey,
      ...serverMeta,
      mimeType: saved.mimeType,
      crewId,
      isRequired: true,
      isReusable: true,
      reusableSource: 'CREW',
      validUntil: effectiveExpire ? formatDate(effectiveExpire) : undefined,
      note: noteText,
    };

    // Đánh dấu scanKey trước khi cập nhật state để tránh useEffect chạy trùng lượt AI thứ 2
    const uploadScanKey = `CREW:${crewId}:${newDoc.id}:${newDoc.storageKey || newDoc.serverUrl || newDoc.fileName}`;
    autoScannedAiKeysRef.current.add(uploadScanKey);

    const matchTargetMember = tripCrew || {
      crewId,
      fullName: catalogCrew?.fullName || '',
      certNumber: catalogCrew?.certNumber || '',
    };
    const isOldDocForSameCrew = (d: UploadedDocument) =>
      d.category === 'CREW_CERTIFICATE' &&
      (d.crewId === crewId ||
        (catalogCrew?.id && d.crewId === catalogCrew.id) ||
        doesDocMatchCrewMember(d, matchTargetMember, catalogCrew));

    let nextUploadedSnapshot: UploadedDocument[] = [];
    setUploadedDocuments((prev) => {
      const cleaned = deduplicateAndCleanTripDocs(
        [...prev.filter((d) => !isOldDocForSameCrew(d)), newDoc],
        crewMembers,
        crewCatalog,
        draftTripNumber
      );
      nextUploadedSnapshot = cleaned;
      return cleaned;
    });

    // Đồng bộ ngay vào danh sách thuyền viên trong chuyến và Danh mục Thuyền viên hệ thống
    setCrewMembers((prev) =>
      prev.map((cm) =>
        cm.crewId === crewId
          ? {
              ...cm,
              isTemporary: false,
            }
          : cm
      )
    );

    if (tripCrew || catalogCrew) {
      const updatedCrewList = crewMembers.map((cm) =>
        cm.crewId === crewId ? { ...cm, isTemporary: false } : cm
      );
      const docsForCatalogSync =
        nextUploadedSnapshot.length > 0
          ? nextUploadedSnapshot
          : deduplicateAndCleanTripDocs(
              [...activeUploadedDocuments.filter((d) => !isOldDocForSameCrew(d)), newDoc],
              updatedCrewList,
              crewCatalog,
              draftTripNumber
            );
      syncTripCrewAndCertificatesToSystem(
        updatedCrewList,
        selectedVesselId,
        docsForCatalogSync,
        currentUser
      );
    }

    // Sau khi đã tải lên Server thành công: bỏ trạng thái "Đang tải..." và chuyển sang ghi chú "Chờ AI phân tích"
    if (serverMeta.serverUploadStatus === 'UPLOADED') {
      setUploadingCrewCertId((prev) => (prev === crewId ? null : prev));
      setCrewAiPending(crewId, true);
      setDocAiPending(newDoc.id, true);
    }

    // Tự động kích hoạt AI đối chiếu tên và bóc tách Số GCNKNCM & Hạn bằng ngay khi tải tệp lên
    await analyzeCrewCertificateWithAi(crewId, { file, docOverride: newDoc });
  };

  const resolveCrewCertDoc = (
    cm: { crewId: string; fullName: string; positionTitle: string; certNumber: string; certExpireDate: string },
    certCheck?: (typeof crewCertChecks)[number]
  ): UploadedDocument | undefined => {
    if (certCheck?.currentStep5Doc) return certCheck.currentStep5Doc;
    const fromUploaded = activeUploadedDocuments.find((d) =>
      doesDocMatchCrewMember(d, cm, certCheck?.matchedCatalogCrew)
    );
    if (fromUploaded) return fromUploaded;
    const att = certCheck?.reusableAttachment || certCheck?.matchedCatalogCrew?.certDocument;
    if (!att) return undefined;
    return {
      id: `DOC-CREW-${certCheck?.matchedCatalogCrew?.id || cm.crewId}`,
      category: 'CREW_CERTIFICATE',
      categoryName: `Chứng chỉ ${cm.positionTitle || 'thuyền viên'}`,
      fileName: att.fileName,
      fileType: att.fileType,
      fileSize: att.fileSize,
      uploadedAt: att.uploadedAt,
      previewUrl: att.previewUrl,
      storageKey: att.storageKey,
      serverUrl: att.serverUrl,
      serverPath: att.serverPath,
      mimeType: att.mimeType,
      crewId: certCheck?.matchedCatalogCrew?.id || cm.crewId,
      isRequired: true,
      isReusable: true,
      reusableSource: 'CREW',
      validUntil: cm.certExpireDate ? formatDate(cm.certExpireDate) : undefined,
      note:
        att.note ||
        `${cm.positionTitle}: ${cm.fullName} • Số bằng ${cm.certNumber}`,
      aiVerification: att.aiVerification,
    };
  };

  const triggerCrewCertUpload = (crewId: string) => {
    step5UploadTargetCrewIdRef.current = crewId;
    step5CrewUploadInputRef.current?.click();
  };

  const handleStep5CrewFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const targetCrewId = step5UploadTargetCrewIdRef.current;
    e.target.value = '';
    if (!file || !targetCrewId) return;
    setUploadingCrewCertId(targetCrewId);
    try {
      await uploadCrewCertificateForMember(targetCrewId, file);
    } catch (err: any) {
      showToast('error', err?.message || 'Không thể tải tệp chứng chỉ lên.');
    } finally {
      setUploadingCrewCertId(null);
    }
  };

  const triggerCategoryDocUpload = (
    category: UploadedDocument['category'],
    useCamera = false
  ) => {
    quickUploadCategoryRef.current = category;
    setSelectedDocCategory(category);
    if (useCamera) {
      cameraInputRef.current?.click();
    } else {
      docFileInputRef.current?.click();
    }
  };

  const handleAddUploadedFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (e.target) e.target.value = '';
    const targetCategory = quickUploadCategoryRef.current || selectedDocCategory;
    quickUploadCategoryRef.current = null;
    if (!file) return;

    setUploadingCategory(targetCategory);
    try {
      if (targetCategory === 'CREW_CERTIFICATE') {
        const targetCrewId = selectedCertCrewId || crewMembers[0]?.crewId || selectedCaptainId;
        await uploadCrewCertificateForMember(targetCrewId, file);
        setDocNoteInput('');
        return;
      }

      const saved = await fileStorageService.saveUploadedFile(
        file,
        `trip_${targetCategory.toLowerCase()}`
      );

      const docId = `DOC-${Date.now()}`;
      const draftTripNumber = getActiveDraftTripNumber();
      let serverMeta: {
        serverUrl?: string;
        serverPath?: string;
        serverStoredName?: string;
        serverUploadStatus: 'UPLOADED' | 'FAILED';
        serverUploadError?: string;
      } = { serverUploadStatus: 'UPLOADED' };
      try {
        const srv = await dossierArchiveService.uploadDataUrlToDossier(draftTripNumber, 'giay-to', {
          fileName: saved.fileName,
          dataUrlOrBase64: saved.optimizedDataUrl,
          mimeType: saved.mimeType,
          category: targetCategory,
          categoryName: categoryNamesMap[targetCategory],
          docId,
          note: docNoteInput.trim() || undefined,
          uploadedByName: currentUser.fullName,
        });
        serverMeta = {
          serverUrl: srv.downloadUrl,
          serverPath: srv.relativePath,
          serverStoredName: srv.storedFileName,
          serverUploadStatus: 'UPLOADED',
          serverUploadError: undefined,
        };
        if (saved.wasEnhanced) {
          showToast(
            'success',
            `Đã làm rõ & nén ảnh "${saved.fileName}" (${saved.originalFileSize} → ${saved.fileSize}) và lưu vào thư mục hồ sơ ${draftTripNumber}.`
          );
        }
      } catch (uploadErr: any) {
        const errMsg =
          uploadErr instanceof Error && uploadErr.message
            ? uploadErr.message
            : 'Không thể kết nối máy chủ lưu trữ hồ sơ.';
        serverMeta = {
          serverUploadStatus: 'FAILED',
          serverUploadError: errMsg,
        };
        showToast(
          'error',
          `Lưu tệp "${saved.fileName}" lên máy chủ thất bại: ${errMsg}. Bạn cần lưu lại lên máy chủ thành công trước khi nộp hồ sơ.`
        );
      }

      const newDoc: UploadedDocument = {
        id: docId,
        category: targetCategory,
        categoryName: categoryNamesMap[targetCategory],
        fileName: saved.fileName,
        fileType: saved.fileType,
        fileSize: saved.fileSize,
        uploadedAt: saved.uploadedAt,
        previewUrl: undefined,
        storageKey: saved.storageKey,
        ...serverMeta,
        mimeType: saved.mimeType,
        isRequired: ['REGISTRATION_CERT', 'TECH_SAFETY_CERT', 'CREW_CERTIFICATE', 'FEE_RECEIPT'].includes(targetCategory),
        isReusable: targetCategory === 'REGISTRATION_CERT' || targetCategory === 'TECH_SAFETY_CERT' || targetCategory === 'CIVIL_INSURANCE',
        reusableSource: 'MANUAL',
        note: docNoteInput.trim() || undefined,
      };

      // Đánh dấu scanKey trước khi cập nhật state để tránh useEffect chạy trùng lượt AI thứ 2
      const uploadScanKey = `DOC:${newDoc.id}:${newDoc.storageKey || newDoc.serverUrl || newDoc.fileName}`;
      autoScannedAiKeysRef.current.add(uploadScanKey);

      manuallyRemovedVesselCatsRef.current.delete(targetCategory);
      setUploadedDocuments((prev) => {
        if (targetCategory === 'REGISTRATION_CERT' || targetCategory === 'TECH_SAFETY_CERT' || targetCategory === 'CIVIL_INSURANCE') {
          return [...prev.filter((d) => d.category !== targetCategory), newDoc];
        }
        if (targetCategory === 'FEE_RECEIPT') {
          const withoutDummyPlaceholders = prev.filter(
            (d) => !(d.category === 'FEE_RECEIPT' && !d.storageKey && !d.previewUrl && !d.serverUrl)
          );
          return [...withoutDummyPlaceholders, newDoc];
        }
        return [...prev, newDoc];
      });
      setDocNoteInput('');
      // Sau khi đã tải lên Server thành công: bỏ trạng thái "Đang tải..." và chuyển sang ghi chú "Chờ AI phân tích"
      if (serverMeta.serverUploadStatus === 'UPLOADED') {
        setUploadingCategory((prev) => (prev === targetCategory ? null : prev));
        setDocAiPending(newDoc.id, true);
      }
      // Tự động chạy AI đọc & bóc tách thời hạn giấy tờ phương tiện vừa tải lên
      await analyzeVesselDocumentWithAi(newDoc, { file });
    } catch (err: any) {
      showToast('error', err?.message || 'Không thể tải tệp lên. Vui lòng chọn tệp PDF hoặc ảnh hợp lệ (<= 15MB).');
    } finally {
      setUploadingCategory(null);
    }
  };

  const handleRemoveUploadedDoc = (id: string) => {
    const target = uploadedDocuments.find((d) => d.id === id);
    if (
      target &&
      (target.category === 'REGISTRATION_CERT' || target.category === 'TECH_SAFETY_CERT')
    ) {
      manuallyRemovedVesselCatsRef.current.add(target.category);
    }
    const remaining = uploadedDocuments.filter((d) => d.id !== id);
    if (
      target?.category === 'FEE_RECEIPT' &&
      !remaining.some((d) => d.category === 'FEE_RECEIPT' && hasRealUploadedFile(d))
    ) {
      setFeeTransactionCode('');
    }
    setUploadedDocuments(remaining);
  };

  // Hiển thị cảnh báo khi tệp lưu lên máy chủ thất bại hoặc tệp không còn trên máy chủ (404)
  const renderDocServerStatusBox = (doc?: UploadedDocument, onReupload?: () => void) => {
    if (!doc) return null;
    const hasLocal = Boolean(doc.storageKey || (doc.previewUrl && doc.previewUrl.startsWith('data:')));
    const isMissing404 =
      doc.serverUploadStatus === 'MISSING_ON_SERVER' ||
      Boolean(doc.serverUrl && confirmedMissingUrls.includes(doc.serverUrl)) ||
      (Boolean(doc.serverUrl) && fileStorageService.isServerUrlKnownMissing(doc.serverUrl) && !hasLocal);

    if (isMissing404) {
      return (
        <div className="mt-1.5 px-2.5 py-2 rounded-lg border bg-red-50 border-red-300 text-red-900 text-[11px] space-y-1 leading-snug">
          <div className="flex items-start gap-1.5 font-extrabold">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-red-600" />
            <span>{FILE_NOT_FOUND_ON_SERVER_MESSAGE}</span>
          </div>
          {onReupload && (
            <button
              type="button"
              onClick={onReupload}
              className="mt-1 px-2.5 py-1 rounded-md text-[10.5px] font-bold bg-red-600 hover:bg-red-700 text-white cursor-pointer transition inline-flex items-center gap-1"
            >
              <Upload className="w-3 h-3" />
              <span>Tải lại tệp ngay</span>
            </button>
          )}
        </div>
      );
    }

    const isServerUploadFailed =
      doc.serverUploadStatus === 'FAILED' || (Boolean(doc.storageKey) && !doc.serverUrl);

    if (isServerUploadFailed) {
      const isRetrying = retryingServerDocId === doc.id;
      return (
        <div className="mt-1.5 px-2.5 py-2 rounded-lg border bg-rose-50 border-rose-300 text-rose-950 text-[11px] space-y-1 leading-snug">
          <div className="flex items-start gap-1.5 font-extrabold">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-600" />
            <span>Chưa lưu được tệp lên máy chủ (không thể nộp hồ sơ)</span>
          </div>
          {doc.serverUploadError && (
            <p className="text-[10.5px] text-rose-800">{doc.serverUploadError}</p>
          )}
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <button
              type="button"
              disabled={isRetrying}
              onClick={() => void retryUploadDocToServer(doc.id)}
              className="px-2.5 py-1 rounded-md text-[10.5px] font-bold bg-rose-600 hover:bg-rose-700 text-white cursor-pointer transition inline-flex items-center gap-1 disabled:opacity-60"
            >
              {isRetrying ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <RotateCcw className="w-3 h-3" />
              )}
              <span>{isRetrying ? 'Đang lưu lại...' : 'Thử lưu lại lên máy chủ'}</span>
            </button>
            {onReupload && (
              <button
                type="button"
                onClick={onReupload}
                className="px-2 py-1 rounded-md text-[10.5px] font-bold bg-white hover:bg-slate-50 text-slate-800 border border-slate-300 cursor-pointer transition"
              >
                Chọn tệp khác
              </button>
            )}
          </div>
        </div>
      );
    }

    return null;
  };

  // Hiển thị trạng thái chờ AI phân tích (khi đã tải lên Server), cảnh báo lỗi máy chủ/404 và cảnh báo khi AI nhận dạng chưa khớp
  const renderCrewAiResultBox = (
    cm: { crewId: string; fullName: string },
    linkedDoc?: UploadedDocument
  ) => {
    const serverStatusBox = renderDocServerStatusBox(linkedDoc, () =>
      triggerCrewCertUpload(cm.crewId)
    );
    const isWaitingAi =
      isDocUploadedToServer(linkedDoc) &&
      (Boolean(aiPendingCrewIds[cm.crewId]) ||
        Boolean(linkedDoc?.id && aiPendingDocIds[linkedDoc.id]));
    const liveEval = getLiveCrewAiEvaluation(cm, linkedDoc);
    const showMismatch = !isWaitingAi && Boolean(liveEval && liveEval.liveStatus === 'MISMATCH');

    if (!serverStatusBox && !isWaitingAi && !showMismatch) return null;

    return (
      <>
        {serverStatusBox}
        {isWaitingAi && (
          <div className="mt-1.5 px-2.5 py-1.5 rounded-lg border bg-blue-50 border-blue-200 text-blue-800 text-[11px] flex items-center gap-1.5 font-semibold leading-snug">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 text-blue-600" />
            <span>Đã tải lên Server — Chờ AI phân tích</span>
          </div>
        )}
        {showMismatch && liveEval && (
          <div className="mt-1.5 px-2.5 py-1.5 rounded-lg border bg-amber-50 border-amber-300 text-amber-950 text-[11px] space-y-1.5 leading-snug">
            <div className="flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
              <span>
                <strong className="font-extrabold">Lệch danh bạ:</strong>{' '}
                {liveEval.verification.extractedHolderName
                  ? `Ảnh ghi "${liveEval.verification.extractedHolderName}" ≠ Danh bạ "${cm.fullName || '—'}"`
                  : liveEval.liveNote}
              </span>
            </div>

            {liveEval.verification.extractedHolderName && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    applyExtractedHolderNameToCrew(
                      cm.crewId,
                      liveEval.verification.extractedHolderName!
                    )
                  }
                  className="px-2 py-1 rounded-md text-[10.5px] font-bold bg-white hover:bg-amber-100/70 text-amber-950 border border-amber-300 cursor-pointer transition"
                >
                  Dùng tên trên GCN ({liveEval.verification.extractedHolderName})
                </button>
                <button
                  type="button"
                  onClick={() => triggerCrewCertUpload(cm.crewId)}
                  className="px-2 py-1 rounded-md text-[10.5px] font-bold bg-amber-600 hover:bg-amber-700 text-white cursor-pointer transition"
                >
                  Tải lại GCN khác
                </button>
              </div>
            )}
          </div>
        )}
      </>
    );
  };

  // Hiển thị trạng thái chờ AI phân tích (khi đã tải lên Server), cảnh báo lỗi máy chủ/404 và cảnh báo khi AI nhận dạng giấy tờ phương tiện chưa khớp
  const renderVesselDocAiResultBox = (doc?: UploadedDocument) => {
    const serverStatusBox = renderDocServerStatusBox(
      doc,
      doc ? () => triggerCategoryDocUpload(doc.category) : undefined
    );
    const isWaitingAi =
      isDocUploadedToServer(doc) && Boolean(doc?.id && aiPendingDocIds[doc.id]);
    const ver = doc?.aiVerification;
    const showMismatch = !isWaitingAi && Boolean(ver && ver.nameMatchStatus === 'MISMATCH');

    if (!serverStatusBox && !isWaitingAi && !showMismatch) return null;

    return (
      <>
        {serverStatusBox}
        {isWaitingAi && (
          <div className="mt-1.5 px-2.5 py-1.5 rounded-lg border bg-blue-50 border-blue-200 text-blue-800 text-[11px] flex items-center gap-1.5 font-semibold leading-snug">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 text-blue-600" />
            <span>Đã tải lên Server — Chờ AI phân tích</span>
          </div>
        )}
        {showMismatch && ver && (
          <div className="mt-1.5 px-2.5 py-1.5 rounded-lg border bg-amber-50 border-amber-300 text-amber-950 text-[11px] leading-snug">
            <div className="flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
              <span>
                <strong className="font-extrabold">Lệch danh bạ tàu:</strong>{' '}
                {ver.extractedVesselName || ver.extractedVesselRegNumber
                  ? `Ảnh ghi "${ver.extractedVesselName || '—'}" (${ver.extractedVesselRegNumber || '—'}) ≠ Danh bạ "${selectedVessel?.name || '—'}" (${selectedVessel?.regNumber || '—'})`
                  : ver.comparisonNote}
              </span>
            </div>
          </div>
        )}
      </>
    );
  };

  // Tự động nạp/dùng lại các giấy tờ dài hạn (Đăng ký phương tiện, An toàn KT/BVMT, Chứng chỉ chuyên môn còn hạn)
  const handleReloadDefaultShipDocs = () => {
    manuallyRemovedVesselCatsRef.current.clear();
    const reusable = buildReusableDocuments(
      selectedVesselId,
      selectedCaptainId,
      crewMembers,
      activeUploadedDocuments,
      true
    );
    const hasReusableInsurance = reusable.some((d) => d.category === 'CIVIL_INSURANCE');
    const preserved = activeUploadedDocuments.filter(
      (d) =>
        (d.category !== 'REGISTRATION_CERT' &&
          d.category !== 'TECH_SAFETY_CERT' &&
          !(d.category === 'CIVIL_INSURANCE' && hasReusableInsurance) &&
          d.category !== 'CREW_CERTIFICATE') ||
        (d.category === 'CREW_CERTIFICATE' &&
          !d.id.startsWith('DOC-CREW-') &&
          !isDocMissingOnServer(d))
    );

    const mergedDocs = deduplicateAndCleanTripDocs(
      [...reusable, ...preserved],
      crewMembers,
      crewCatalog,
      getActiveDraftTripNumber()
    );
    setUploadedDocuments(mergedDocs);
    void syncReusedDocsIntoCurrentTripFolder(mergedDocs, { silent: false });
    const reusedCount = crewCertChecks.filter((c) => c.canReuse).length;
    const reqCount = crewCertChecks.filter((c) => c.requiresStep5Upload).length;
    showToast(
      reqCount > 0 ? 'info' : 'success',
      reqCount > 0
        ? `Đã đồng bộ giấy tờ tàu ${selectedVessel?.name} và tự động dùng lại ${reusedCount} chứng chỉ còn hạn. Lưu ý: Còn ${reqCount} thuyền viên chưa có chứng chỉ hợp lệ cần bổ sung bên dưới.`
        : `Đã đồng bộ và dùng lại thành công toàn bộ giấy tờ tàu ${selectedVessel?.name} và ${reusedCount} chứng chỉ thuyền viên còn hạn!`
    );
  };

  // ==========================================
  // SAO CHÉP & THỬ NGHIỆM KỊCH BẢN
  // ==========================================
  const handleCopyFromPreviousTrip = () => {
    const prev = repository.getLatestTripForVessel(selectedVesselId);
    if (!prev) {
      showToast('info', `Tàu ${selectedVessel?.name} chưa có chuyến đi nào trước đó để sao chép.`);
      return;
    }
    setPendingCopyTrip(prev);
  };

  const handleConfirmCopyFromPreviousTrip = async () => {
    const prev = pendingCopyTrip;
    if (!prev || isCopyingPrevTrip) return;

    setIsCopyingPrevTrip(true);
    try {
      const copiedCrew = prev.crewMembers.map((c) => ({
        crewId: c.crewId,
        fullName: c.fullName,
        positionTitle: c.positionTitle,
        certNumber: c.certNumber,
        certExpireDate: c.certExpireDate,
        nationality: c.nationality || 'Việt Nam',
        birthDate: c.birthDate || '1982',
        birthPlace: c.birthPlace || 'Quảng Ngãi',
        passportNumber: c.passportNumber || '',
      }));
      setCrewMembers(copiedCrew);
      const copiedCaptain = copiedCrew.find((m) =>
        (m.positionTitle || '').toLowerCase().includes('thuyền trưởng')
      );
      if (copiedCaptain && crewCatalog.some((c) => c.id === copiedCaptain.crewId)) {
        setSelectedCaptainId(copiedCaptain.crewId);
      }
      setCargoTons(prev.cargoTons);
      setCargoDescription(prev.cargoDescription || '');
      setTripSeqOfDay((prev.tripSeqOfDay || 1) + 1);
      if (isCaptain && selectedVessel) {
        lifeJacketsManuallyEditedRef.current = false;
        setActualLifeJackets((Number(selectedVessel.maxPassengers) || 0) + 3);
      }

      const targetTripNumber = getActiveDraftTripNumber();
      let copiedCount = 0;
      let missingNames = '';
      let failedNames = '';

      if (prev.uploadedDocuments && prev.uploadedDocuments.length > 0) {
        manuallyRemovedVesselCatsRef.current.clear();
        const preparedDocs: UploadedDocument[] = deduplicateAndCleanTripDocs(
          prev.uploadedDocuments.map((doc) => ({
            ...doc,
            serverUploadStatus: undefined,
            serverUploadError: undefined,
          })),
          copiedCrew,
          crewCatalog,
          targetTripNumber
        );
        const copyResult = await dossierArchiveService.ensureTripDocumentsOwnedOnServer(
          targetTripNumber,
          preparedDocs,
          currentUser.fullName
        );
        const dbSafeDocs = deduplicateAndCleanTripDocs(
          dossierArchiveService.stripInlinePreviewsForDb(copyResult.updatedDocs),
          copiedCrew,
          crewCatalog,
          targetTripNumber
        );
        setUploadedDocuments(dbSafeDocs);
        copiedCount = copyResult.copiedCount + copyResult.uploadedCount;
        missingNames = copyResult.missingOnServerDocs
          .map((d) => d.fileName || d.categoryName)
          .join(', ');
        failedNames = copyResult.failedDocs
          .map((d) => d.fileName || d.categoryName)
          .join(', ');
      }

      setPendingCopyTrip(null);

      if (missingNames) {
        showToast(
          'error',
          `Đã sao chép thông tin chuyến ${prev.tripNumber}, nhưng có tệp không còn trên máy chủ – vui lòng tải lại ở Bước 5: ${missingNames}.`
        );
      } else if (failedNames) {
        showToast(
          'error',
          `Đã sao chép thông tin chuyến ${prev.tripNumber}, nhưng chưa sao chép được tệp vào thư mục ${targetTripNumber}: ${failedNames}.`
        );
      } else if (copiedCount > 0) {
        showToast(
          'success',
          `Đã sao chép chuyến ${prev.tripNumber} và copy ${copiedCount} tệp giấy tờ vào thư mục hồ sơ mới ${targetTripNumber}!`
        );
      } else {
        showToast(
          'success',
          'Đã sao chép thành công! Thông tin đội ngũ, hàng hóa và giấy tờ đã được nạp sẵn.'
        );
      }
    } catch (err: any) {
      showToast(
        'error',
        err?.message || 'Không thể sao chép tệp giấy tờ từ chuyến trước sang thư mục hồ sơ mới.'
      );
    } finally {
      setIsCopyingPrevTrip(false);
    }
  };

  const handleCopyCrewFromPrevious = async () => {
    const prev = repository.getLatestTripForVessel(selectedVesselId);
    if (!prev || !prev.crewMembers || prev.crewMembers.length === 0) {
      showToast('info', 'Chưa có danh sách thuyền viên chuyến trước của tàu này.');
      return;
    }
    const copiedCrew = prev.crewMembers.map((c) => ({
      crewId: c.crewId,
      fullName: c.fullName,
      positionTitle: c.positionTitle,
      certNumber: c.certNumber,
      certExpireDate: c.certExpireDate,
      nationality: c.nationality || 'Việt Nam',
      birthDate: c.birthDate || '1982',
      birthPlace: c.birthPlace || 'Quảng Ngãi',
      passportNumber: c.passportNumber || '',
    }));
    setCrewMembers(copiedCrew);
    const copiedCaptain = copiedCrew.find((m) =>
      (m.positionTitle || '').toLowerCase().includes('thuyền trưởng')
    );
    if (copiedCaptain && crewCatalog.some((c) => c.id === copiedCaptain.crewId)) {
      setSelectedCaptainId(copiedCaptain.crewId);
    }

    // Đồng thời copy tệp chứng chỉ thuyền viên từ chuyến trước vào thư mục hồ sơ mới trên Server
    const prevCrewCertDocs = deduplicateAndCleanTripDocs(
      (prev.uploadedDocuments || []).filter(
        (d) => d.category === 'CREW_CERTIFICATE' && (d.serverUrl || d.storageKey)
      ),
      copiedCrew,
      crewCatalog
    );
    if (prevCrewCertDocs.length > 0) {
      const targetTripNumber = getActiveDraftTripNumber();
      const copyRes = await dossierArchiveService.ensureTripDocumentsOwnedOnServer(
        targetTripNumber,
        prevCrewCertDocs.map((d) => ({
          ...d,
          serverUploadStatus: undefined,
          serverUploadError: undefined,
        })),
        currentUser.fullName
      );
      const dbSafeCrewDocs = dossierArchiveService.stripInlinePreviewsForDb(copyRes.updatedDocs);
      setUploadedDocuments((prevDocs) => {
        const keptNonCrew = prevDocs.filter((d) => d.category !== 'CREW_CERTIFICATE');
        return deduplicateAndCleanTripDocs(
          [...keptNonCrew, ...dbSafeCrewDocs],
          copiedCrew,
          crewCatalog,
          targetTripNumber
        );
      });
      if (copyRes.copiedCount + copyRes.uploadedCount > 0) {
        showToast(
          'success',
          `Đã nạp đội ngũ thuyền viên và copy ${copyRes.copiedCount + copyRes.uploadedCount} chứng chỉ từ chuyến ${prev.tripNumber} vào thư mục ${targetTripNumber}!`
        );
        return;
      }
    }
    showToast('success', 'Đã nạp nguyên đội ngũ thuyền viên của chuyến gần nhất!');
  };

  // Tự động lưu nháp khi đổi bước
  const handleStepChange = (newStep: number) => {
    if (currentStep === 1 && newStep > 1 && departureValidation.isTooSoon) {
      showToast(
        'error',
        `Thời gian dự kiến rời bến (${departureHour}:${departureMinute} ngày ${formatDate(departureDate)}) không được nhỏ hơn hiện tại + 30 phút (tối thiểu từ ${departureValidation.minTimeString}).`
      );
      return;
    }
    handleSaveDraft(false);
    setCurrentStep(newStep);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Lưu nháp
  const handleSaveDraft = (showToastMsg = true) => {
    const saved = repository.saveDraftTrip(
      {
        ...currentDraftTrip,
        id: existingTrip?.id || stableNewTripIdRef.current,
        tripNumber: existingTrip?.tripNumber || stableNewTripNumberRef.current,
        rulesCheckResults: evaluation.results,
        uploadedDocuments: activeUploadedDocuments,
        feeTransactionCode: hasFeeReceiptImage && feeTransactionCode.trim() ? feeTransactionCode.trim() : undefined,
      } as TripRecord,
      currentUser
    );
    syncTripCrewAndCertificatesToSystem(crewMembers, selectedVesselId, activeUploadedDocuments, currentUser);
    const nowTime = new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    if (showToastMsg && saved) {
      showToast('success', `Đã lưu bản nháp ${saved.tripNumber} thành công (${nowTime}).`);
    }
  };

  // Rút hồ sơ trước khi cấp phép
  const handleConfirmWithdraw = () => {
    if (!existingTrip) return;
    const res = repository.withdrawTripDossier(
      existingTrip.id,
      currentUser,
      withdrawReason.trim() || 'Chủ tàu / Thuyền trưởng chủ động rút hồ sơ'
    );
    setShowWithdrawModal(false);
    if (!res.success) {
      showToast('error', res.error || 'Không thể rút hồ sơ này.');
      return;
    }
    showToast('info', `Đã rút hồ sơ ${existingTrip.tripNumber}.`);
    setTimeout(() => onNavigate('trips'), 550);
  };

  // Nộp hồ sơ chính thức (Bước 6)
  const handleSubmitTrip = async () => {
    if (isSubmittingTrip) return;

    if (missingOrExpiredCrewCerts.length > 0) {
      const names = missingOrExpiredCrewCerts
        .map((c) => `${c.fullName || c.positionTitle} (${c.isExpired ? 'Hết hạn' : 'Chưa nộp trước đó'})`)
        .join(', ');
      showToast(
        'error',
        `Chưa đủ chứng chỉ chuyên môn hợp lệ cho: ${names}. Vui lòng bổ sung chứng chỉ mới và ngày hết hạn còn hiệu lực ở Bước 5.`
      );
      setCurrentStep(5);
      return;
    }

    if (step6InspectionSummary.hasBlockingFailure) {
      const firstFailed = step6InspectionSummary.items.find((i) => i.status === 'FAILED');
      showToast(
        'error',
        firstFailed
          ? `[${firstFailed.code}] ${firstFailed.message}`
          : 'Hồ sơ có hạng mục kiểm tra chưa đạt. Vui lòng khắc phục trước khi gửi.'
      );
      if (firstFailed?.targetStep === 5) {
        setCurrentStep(5);
      }
      return;
    }

    if (evaluation.hasBlockingFailure) {
      const firstBlocker = evaluation.results.find(
        (r) => r.status === 'FAILED' && r.severity === 'BLOCKING'
      );
      showToast(
        'error',
        firstBlocker
          ? `[${firstBlocker.ruleCode}] ${firstBlocker.message}`
          : 'Hồ sơ có lỗi vi phạm điều kiện an toàn. Vui lòng khắc phục trước khi gửi.'
      );
      return;
    }

    if (step6InspectionSummary.hasWarning && !acceptedWarningConsent) {
      showToast('error', 'Vui lòng tích vào ô xác nhận các cảnh báo trước khi gửi hồ sơ.');
      return;
    }

    const targetTripNumber = getActiveDraftTripNumber();
    setIsSubmittingTrip(true);
    try {
      // Bảo đảm toàn bộ tệp mới tải lên và tệp dùng lại đều đã lưu/sao chép vào đúng thư mục máy chủ của hồ sơ hiện tại
      const serverSyncCheck = await dossierArchiveService.ensureTripDocumentsOwnedOnServer(
        targetTripNumber,
        activeUploadedDocuments,
        currentUser.fullName
      );
      // Cơ sở dữ liệu chỉ lưu đường dẫn trên Server (loại bỏ dữ liệu ảnh base64 nội tuyến)
      const finalDocuments = deduplicateAndCleanTripDocs(
        dossierArchiveService.stripInlinePreviewsForDb(serverSyncCheck.updatedDocs),
        crewMembers,
        crewCatalog,
        targetTripNumber
      );
      setUploadedDocuments(finalDocuments);

      if (serverSyncCheck.missingOnServerDocs.length > 0) {
        const missingNames = serverSyncCheck.missingOnServerDocs
          .map((d) => d.fileName || d.categoryName)
          .join(', ');
        showToast(
          'error',
          `Không thể nộp hồ sơ: ${FILE_NOT_FOUND_ON_SERVER_MESSAGE} (${missingNames}).`
        );
        setCurrentStep(5);
        return;
      }

      const unsyncedDocs = finalDocuments.filter(
        (d) => d.serverUploadStatus === 'FAILED' || (Boolean(d.storageKey) && !d.serverUrl)
      );
      if (serverSyncCheck.failedDocs.length > 0 || unsyncedDocs.length > 0) {
        const failedNames = [
          ...serverSyncCheck.failedDocs.map((d) => d.fileName || d.categoryName),
          ...unsyncedDocs.map((d) => d.fileName || d.categoryName),
        ]
          .filter((v, idx, arr) => arr.indexOf(v) === idx)
          .join(', ');
        showToast(
          'error',
          `Không thể nộp hồ sơ vì có tệp chưa lưu được lên máy chủ: ${failedNames}. Vui lòng kiểm tra và tải lại ở Bước 5.`
        );
        setCurrentStep(5);
        return;
      }

      const res = repository.submitTripDossier(
        {
          ...currentDraftTrip,
          id: existingTrip?.id || stableNewTripIdRef.current,
          tripNumber: targetTripNumber,
          uploadedDocuments: finalDocuments,
          feeTransactionCode:
            finalDocuments.some((d) => d.category === 'FEE_RECEIPT' && hasRealUploadedFile(d)) &&
            feeTransactionCode.trim()
              ? feeTransactionCode.trim()
              : undefined,
        } as TripRecord,
        currentUser
      );

      if (!res.success || !res.trip) {
        showToast('error', res.error || 'Không thể nộp hồ sơ. Vui lòng kiểm tra lại.');
        return;
      }

      const submittedTrip = res.trip;
      syncTripCrewAndCertificatesToSystem(crewMembers, selectedVesselId, finalDocuments, currentUser);
      void firestoreSyncService.flushBucketNow('trips');

      try {
        await dossierArchiveService.syncTripToServer(submittedTrip, {
          actorName: currentUser.fullName,
          syncPendingAttachments: false,
        });
      } catch (archiveErr: any) {
        console.warn('[CreateTripPage] Đồng bộ bản ghi ho-so-chuyen.json sau nộp hồ sơ thất bại:', archiveErr);
      }

      const emailStage =
        normalizeStatus(submittedTrip.status) === 'CHO_SO_XU_LY'
          ? 'RESUBMITTED_TO_DEPT'
          : 'NEW_DOSSIER_TO_PORT';
      void dispatchNewDossierEmailNotification({
        trip: submittedTrip,
        actor: currentUser,
        stage: emailStage,
        isResubmission: existingTrip ? normalizeStatus(existingTrip.status) === 'TRA_CHU_TAU' : false,
      }).catch(() => {});

      const destinationText =
        normalizeStatus(submittedTrip.status) === 'CHO_SO_XU_LY'
          ? 'Hồ sơ đã chuyển thẳng về Chuyên viên Phòng ATGT (Sở Xây dựng) và gửi email thông báo nhóm xử lý tiếp theo (Giám đốc BQL Cảng, Trưởng phòng ATGT).'
          : `Hồ sơ đã chuyển về Ban Quản lý Cảng (${submittedTrip.departurePortName}) và gửi email thông báo nhóm xử lý tiếp theo (Giám đốc BQL Cảng, Trưởng phòng ATGT).`;
      showToast(
        'success',
        `Nộp hồ sơ ${submittedTrip.tripNumber} thành công! ${destinationText}`
      );
      setTimeout(() => onNavigate('trip-detail', submittedTrip.id), 650);
    } catch (err: any) {
      showToast(
        'error',
        err?.message || 'Không thể xác nhận lưu tệp lên máy chủ. Vui lòng kiểm tra kết nối và thử lại.'
      );
    } finally {
      setIsSubmittingTrip(false);
    }
  };

  // Chat AI
  const handleSendAiChatMessage = async () => {
    if (!aiChatInput.trim()) return;
    const userText = aiChatInput.trim();
    setAiChatInput('');
    setAiChatMessages((prev) => [...prev, { role: 'user', text: userText }]);
    setIsAiReplying(true);

    try {
      const stepNames = [
        '1. Thông tin chung',
        '2. Danh sách thuyền viên',
        '3. Danh sách hành khách',
        '4. Hàng hóa & ghi chú',
        '5. Tải lên giấy tờ đính kèm',
        '6. Nộp hồ sơ',
      ];
      const reply = await GeminiService.getFilingGuidance(userText, {
        stepIndex: currentStep,
        stepName: stepNames[currentStep - 1] || 'Khai hồ sơ',
        rejectionReason: existingTrip?.rejectReason,
      });
      setAiChatMessages((prev) => [...prev, { role: 'assistant', text: reply }]);
    } catch (err) {
      setAiChatMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: 'Xin lỗi thuyền trưởng, hệ thống đang bận. Anh/chị hãy kiểm tra kỹ các trường có dấu sao đỏ nhé!',
        },
      ]);
    } finally {
      setIsAiReplying(false);
    }
  };

  // Nếu là chủ tàu / thuyền trưởng, chặn sửa hồ sơ không thuộc các phương tiện được phân quyền
  if (
    currentUser.role === 'CAPTAIN' &&
    existingTrip &&
    selectableVessels.length > 0 &&
    !selectableVessels.some((v) => v.id === existingTrip.vesselId)
  ) {
    return (
      <div className="p-8 text-center bg-white rounded-2xl border border-rose-200 shadow-sm max-w-xl mx-auto my-12 animate-in fade-in">
        <div className="w-12 h-12 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center mx-auto mb-4">
          <AlertCircle className="w-6 h-6" />
        </div>
        <h2 className="text-base font-bold text-slate-900">Không có quyền sửa hồ sơ này</h2>
        <p className="text-slate-600 text-xs mt-2 leading-relaxed">
          Bạn chỉ có thể chỉnh sửa hồ sơ của các phương tiện thuộc quyền sở hữu/phụ trách của tài khoản này ({existingTrip.vesselName} - {existingTrip.vesselRegNumber} không nằm trong danh sách tàu của bạn).
        </p>
        <button
          onClick={() => onNavigate('trips')}
          className="mt-5 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold transition shadow-xs cursor-pointer"
        >
          Quay lại danh sách hồ sơ của tàu bạn
        </button>
      </div>
    );
  }

  return (
    <div
      className={`w-full mx-auto ${
        isCaptain ? 'space-y-2.5 sm:space-y-3 pb-8' : 'space-y-5 pb-16'
      } font-sans transition-all duration-300`}
    >
      {/* TOAST PHẢN HỒI KHÔNG CHẶN TRÌNH DUYỆT */}
      {toastBanner && (
        <div
          className={`fixed top-20 right-4 left-4 sm:left-auto sm:max-w-md z-50 px-4 py-3 rounded-2xl shadow-xl border flex items-start justify-between gap-2.5 text-xs font-bold animate-in fade-in ${
            toastBanner.type === 'error'
              ? 'bg-red-600 text-white border-red-400'
              : toastBanner.type === 'warning'
              ? 'bg-amber-500 text-slate-950 border-amber-300'
              : toastBanner.type === 'success'
              ? 'bg-emerald-700 text-white border-emerald-400'
              : 'bg-[#07244d] text-white border-[#1d4e9e]'
          }`}
        >
          <span className="leading-relaxed">{toastBanner.message}</span>
          <button
            type="button"
            onClick={() => setToastBanner(null)}
            className={`${
              toastBanner.type === 'warning'
                ? 'text-slate-900/75 hover:text-slate-950'
                : 'text-white/80 hover:text-white'
            } font-bold px-1 shrink-0 cursor-pointer`}
          >
            ✕
          </button>
        </div>
      )}

      {/* CẢNH BÁO HỒ SƠ BỊ TRẢ LẠI (NẾU CÓ) */}
      {isRejected && existingTrip && (
        <div
          className={`${
            isCaptain ? 'p-3 rounded-xl gap-2' : 'p-4 rounded-2xl gap-3'
          } bg-red-600 text-white shadow-md flex items-start animate-in fade-in`}
        >
          <AlertCircle className={`${isCaptain ? 'w-5 h-5' : 'w-6 h-6'} text-white shrink-0 mt-0.5`} />
          <div className="flex-1 space-y-1">
            <h3 className={`${isCaptain ? 'text-xs sm:text-sm' : 'text-sm'} font-black uppercase tracking-wide`}>
              HỒ SƠ BỊ TRẢ LẠI TỪ {getRejectedOriginLabel(existingTrip).toUpperCase()}
              {existingTrip.lastReturnInfo?.nguoiTraTen ||
              existingTrip.lastReturnInfo?.traBoiName ||
              existingTrip.rejectedByName
                ? ` — CÁN BỘ: ${
                    existingTrip.lastReturnInfo?.nguoiTraTen ||
                    existingTrip.lastReturnInfo?.traBoiName ||
                    existingTrip.rejectedByName
                  }`
                : ''}
            </h3>
            {existingTrip.lastReturnInfo?.phamVi && (
              <p className="text-[11px] font-bold text-amber-200">
                Phạm vi yêu cầu chỉnh sửa: {getReturnScopeLabel(existingTrip.lastReturnInfo.phamVi)}
              </p>
            )}
            <p className="text-xs text-red-100">
              Lý do trả lại:{' '}
              <strong className="underline text-white text-sm">
                {existingTrip.lastReturnInfo?.lyDo ||
                  existingTrip.rejectReason ||
                  'Phương tiện, thuyền viên hoặc hồ sơ chưa đủ điều kiện xuất bến.'}
              </strong>
            </p>
            <p className="text-[11px] text-red-100">
              {existingTrip.lastReturnInfo?.benTra === 'BIEN_PHONG'
                ? 'Quy tắc R12: Biên phòng trả lại do phát hiện sai lệch người/hành khách tại bến. Khi gửi lại, Giấy phép cũ sẽ bị thu hồi và hồ sơ đi lại qua BQL Cảng → Sở.'
                : existingTrip.lastReturnInfo?.benTra === 'CHUYEN_VIEN'
                ? 'Chuyên viên Phòng ATGT xác định thiếu sót thuộc hồ sơ Chủ tàu. Sau khi chỉnh sửa và nộp lại ở Bước 6, hồ sơ sẽ chuyển thẳng về Chuyên viên Sở tiếp tục xử lý.'
                : 'Ban Quản lý Cảng yêu cầu chỉnh sửa/bổ sung. Sau khi sửa và nộp lại ở Bước 6, hồ sơ sẽ chuyển lại Ban Quản lý Cảng kiểm tra.'}
            </p>
          </div>
        </div>
      )}

      {/* THANH TIẾN ĐỘ 6 BƯỚC (STEPPER 6 BƯỚC) */}
      <div
        className={
          isCaptain
            ? 'bg-white/95 rounded-2xl border border-[#dce8f7] shadow-[0_8px_24px_-12px_rgba(10,60,130,0.12)] p-2.5 sm:p-3'
            : 'bg-white/95 rounded-[20px] sm:rounded-[24px] border border-[#dce8f7] shadow-[0_12px_32px_-12px_rgba(10,60,130,0.12)] p-4 sm:p-5'
        }
      >
        <div
          className={`flex items-center justify-between ${
            isCaptain ? 'mb-2 text-xs' : 'mb-3 text-sm'
          } gap-2 flex-wrap`}
        >
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            <span className={`font-black text-[#07244d] ${isCaptain ? 'text-xs sm:text-sm' : 'text-base sm:text-lg'} shrink-0`}>
              BƯỚC {currentStep}/6:
            </span>
            <span
              className={`font-extrabold text-[#0d62e8] ${
                isCaptain ? 'text-xs sm:text-sm truncate' : 'text-sm sm:text-base hidden sm:inline'
              }`}
            >
              {currentStep === 1 && 'Thông tin chung (Bản khai chung)'}
              {currentStep === 2 && 'Thuyền viên trực ca (Danh sách thuyền viên)'}
              {currentStep === 3 && 'Danh sách hành khách vận tải'}
              {currentStep === 4 && 'Hàng hóa, áo phao & ghi chú'}
              {currentStep === 5 && 'Tải lên giấy tờ đính kèm'}
              {currentStep === 6 && 'Kiểm tra tàu, thuyền viên, hàng hóa & giấy tờ'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {!isCaptain && (
              <span className="sm:hidden text-xs font-bold text-[#0d62e8]">
                {currentStep === 1 && 'Thông tin chung'}
                {currentStep === 2 && 'Thuyền viên'}
                {currentStep === 3 && 'Hành khách'}
                {currentStep === 4 && 'Hàng hóa'}
                {currentStep === 5 && 'Giấy tờ'}
                {currentStep === 6 && 'Nộp hồ sơ'}
              </span>
            )}
            {canDeleteExistingDraft && existingTrip && (
              <button
                type="button"
                onClick={() => setShowDeleteDraftModal(true)}
                className={`inline-flex items-center gap-1 ${
                  isCaptain ? 'px-2.5 py-1 text-[11px]' : 'px-3 py-1.5 text-xs'
                } rounded-full bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-extrabold transition cursor-pointer whitespace-nowrap`}
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Xóa hồ sơ nháp</span>
              </button>
            )}
          </div>
        </div>

        {/* Thanh Stepper 6 bước */}
        <div
          className={`grid ${
            isCaptain ? 'grid-cols-6 gap-1 sm:gap-1.5' : 'grid-cols-3 sm:grid-cols-6 gap-2 sm:gap-2.5'
          }`}
        >
          {[
            { step: 1, label: '1. Thông tin chung', shortLabel: 'Chung', icon: Ship },
            { step: 2, label: '2. Thuyền viên', shortLabel: 'Thuyền viên', icon: Users },
            { step: 3, label: '3. Hành khách', shortLabel: 'Khách', icon: UserCheck },
            { step: 4, label: '4. Hàng hóa', shortLabel: 'Hàng hóa', icon: Package },
            { step: 5, label: '5. Giấy tờ', shortLabel: 'Giấy tờ', icon: Paperclip },
            { step: 6, label: '6. Nộp hồ sơ', shortLabel: 'Nộp HS', icon: ShieldCheck },
          ].map((item) => {
            const Icon = item.icon;
            const isDone = item.step < currentStep;
            const isCurrent = item.step === currentStep;
            const stepMissingCount = isCaptain
              ? item.step === 2
                ? missingServerDocsInfo.crewMissingItems.length
                : item.step === 5
                ? missingServerDocsInfo.allMissingItems.length
                : 0
              : 0;
            const hasStepMissingError = stepMissingCount > 0;
            return (
              <button
                key={item.step}
                onClick={() => handleStepChange(item.step)}
                title={
                  hasStepMissingError
                    ? `Có ${stepMissingCount} giấy tờ lỗi: ${FILE_NOT_FOUND_ON_SERVER_MESSAGE}`
                    : undefined
                }
                className={`relative ${
                  isCaptain
                    ? 'py-1.5 px-1 sm:px-1.5 rounded-xl gap-0.5'
                    : 'py-2.5 sm:py-3 px-1.5 sm:px-2 rounded-2xl gap-1'
                } text-center flex flex-col items-center justify-center transition cursor-pointer select-none min-w-0 ${
                  isCurrent
                    ? hasStepMissingError
                      ? 'bg-red-600 text-white font-black shadow-sm ring-2 ring-red-300'
                      : 'bg-[#0d62e8] text-white font-black shadow-sm ring-2 ring-blue-300'
                    : hasStepMissingError
                    ? 'bg-red-50 text-red-800 hover:bg-red-100 font-extrabold border border-red-300'
                    : isDone
                    ? 'bg-[#daf5e7] text-[#0c7a45] hover:bg-emerald-100 font-bold border border-[#a9e4c5]'
                    : 'bg-[#f4f8ff] text-[#07244d] hover:bg-[#edf4fe] font-semibold border border-[#dce8f7]'
                }`}
              >
                {hasStepMissingError && (
                  <span
                    className={`absolute -top-1.5 -right-1 inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full text-[9px] font-black leading-none shadow-xs ${
                      isCurrent ? 'bg-amber-300 text-red-950' : 'bg-red-600 text-white'
                    }`}
                  >
                    {stepMissingCount}
                  </span>
                )}
                <div className="flex items-center gap-1">
                  <Icon className={isCaptain ? 'w-3.5 h-3.5 shrink-0' : 'w-4 h-4 sm:w-5 sm:h-5 shrink-0'} />
                  <span className={isCaptain ? 'text-[11px] sm:text-xs font-black' : 'text-xs sm:text-sm font-black'}>
                    {item.step}
                  </span>
                </div>
                <span
                  className={`${
                    isCaptain ? 'text-[10px] sm:text-[11px]' : 'text-[11px] sm:text-xs'
                  } truncate max-w-full font-bold leading-tight`}
                >
                  {isCaptain ? (
                    <>
                      <span className="sm:hidden">{item.shortLabel}</span>
                      <span className="hidden sm:inline">{item.label}</span>
                    </>
                  ) : (
                    item.label
                  )}
                </span>
              </button>
            );
          })}
        </div>

        {/* Cảnh báo nhanh cho chủ tàu khi hồ sơ có tệp không còn trên máy chủ ở Bước 2 / Bước 5 */}
        {isCaptain &&
          missingServerDocsInfo.hasStep5Missing &&
          currentStep !== 2 &&
          currentStep !== 5 && (
            <div className="mt-2 px-2.5 py-2 rounded-xl bg-red-50 border border-red-300 text-red-900 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex items-start sm:items-center gap-1.5 min-w-0 flex-1">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5 sm:mt-0" />
                <span className="font-bold leading-snug">
                  Hồ sơ có <strong>{missingServerDocsInfo.allMissingItems.length} giấy tờ</strong> lỗi{' '}
                  <strong className="underline">{FILE_NOT_FOUND_ON_SERVER_MESSAGE}</strong>.
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {missingServerDocsInfo.hasStep2Missing && (
                  <button
                    type="button"
                    onClick={() => handleStepChange(2)}
                    className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white font-extrabold text-[11px] cursor-pointer transition whitespace-nowrap"
                  >
                    Bổ sung Bước 2 ({missingServerDocsInfo.crewMissingItems.length})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleStepChange(5)}
                  className="px-2.5 py-1 rounded-lg bg-white hover:bg-red-100 text-red-800 border border-red-300 font-extrabold text-[11px] cursor-pointer transition whitespace-nowrap"
                >
                  Bổ sung Bước 5 ({missingServerDocsInfo.allMissingItems.length})
                </button>
              </div>
            </div>
          )}
      </div>

      {/* ======================================================== */}
      {/* KHUNG FORM CÁC BƯỚC & FOOTER CHUYỂN BƯỚC THỐNG NHẤT */}
      {/* ======================================================== */}
      <div
        className={`bg-white/95 ${
          isCaptain ? 'rounded-2xl' : 'rounded-[20px] sm:rounded-[24px]'
        } border border-[#dce8f7] shadow-[0_12px_32px_-12px_rgba(10,60,130,0.12)] overflow-hidden`}
      >
        {/* NỘI DUNG TỪNG BƯỚC */}
        <div className={isCaptain ? 'p-3 sm:p-4' : 'p-5 sm:p-7'}>
          {/* BƯỚC 1: THÔNG TIN CHUNG (DẠNG DANH SÁCH MÀU NỀN CHẴN LẺ) */}
          {currentStep === 1 && (
            <div className={isCaptain ? 'space-y-3' : 'space-y-5'}>
              <div
                className={`border-b border-slate-200 ${
                  isCaptain ? 'pb-2' : 'pb-3'
                } flex items-center justify-between flex-wrap gap-2`}
              >
                <div>
                  <h2
                    className={`${
                      isCaptain ? 'text-sm sm:text-base' : 'text-base'
                    } font-extrabold text-slate-900 flex items-center gap-1.5`}
                  >
                    <Ship className={`${isCaptain ? 'w-4 h-4' : 'w-5 h-5'} text-blue-600 shrink-0`} />
                    Bước 1: Thông tin chung
                  </h2>
                  {!isCaptain && (
                    <p className="text-xs text-slate-500 mt-0.5">
                      Kê khai thông tin chuyến đi, phương tiện VR-SB, tuyến hành trình và thời gian rời bến
                    </p>
                  )}
                </div>

                <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={handleCopyFromPreviousTrip}
                    className={`${
                      isCaptain ? 'px-2.5 py-1 text-[11px] rounded-lg' : 'px-3 py-1.5 text-xs rounded-xl'
                    } bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold inline-flex items-center gap-1.5 border border-slate-200 cursor-pointer whitespace-nowrap shrink-0`}
                    title="Sao chép toàn bộ thông tin từ chuyến trước của tàu này"
                  >
                    <Copy className="w-3.5 h-3.5 text-blue-600" />
                    <span>Lấy chuyến trước</span>
                  </button>

                  {/* Chọn Đến hoặc Rời */}
                  <div className="flex items-center gap-1 p-0.5 sm:p-1 bg-slate-100 rounded-lg sm:rounded-xl border border-slate-200 shrink-0">
                    <button
                      type="button"
                      onClick={() => setMovementType('DEPARTURE')}
                      className={`${
                        isCaptain ? 'px-2.5 py-1 text-[11px]' : 'px-3 py-1 text-xs'
                      } rounded-md sm:rounded-lg font-bold transition cursor-pointer whitespace-nowrap ${
                        movementType === 'DEPARTURE' ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Rời bến
                    </button>
                    <button
                      type="button"
                      onClick={() => setMovementType('ARRIVAL')}
                      className={`${
                        isCaptain ? 'px-2.5 py-1 text-[11px]' : 'px-3 py-1 text-xs'
                      } rounded-md sm:rounded-lg font-bold transition cursor-pointer whitespace-nowrap ${
                        movementType === 'ARRIVAL' ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Đến bến
                    </button>
                  </div>
                </div>
              </div>

              {isCaptain ? (
                /* Giao diện lưới 2 cột gọn gàng tiết kiệm chiều cao & chiều rộng cho Chủ tàu */
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5 text-xs">
                  {/* Khối 1: Phương tiện VR-SB */}
                  <div className="p-2.5 sm:p-3 bg-[#f4f8ff] rounded-xl border border-[#cfe0f5] space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-extrabold text-[#07244d] text-xs">1. Phương tiện VR-SB (*)</span>
                      {selectedVessel && (
                        <span className="text-[10.5px] font-bold text-blue-800 bg-white px-2 py-0.5 rounded border border-blue-200 tabular-nums">
                          {selectedVessel.maxPassengers} khách · {selectedVessel.maxCargoTons}T
                        </span>
                      )}
                    </div>

                    {selectableVessels.length === 0 ? (
                      <div className="p-2.5 bg-amber-50 border border-amber-300 rounded-lg space-y-1.5">
                        <p className="text-xs font-bold text-amber-900">Chưa có phương tiện nào trong danh mục.</p>
                        <button
                          type="button"
                          onClick={() => onNavigate('vessels')}
                          className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold rounded-lg transition cursor-pointer"
                        >
                          Mở Danh mục Phương tiện
                        </button>
                      </div>
                    ) : selectableVessels.length <= 1 ? (
                      <div className="px-2.5 py-1.5 bg-white border border-blue-200 rounded-lg flex items-center justify-between gap-2">
                        <span className="text-xs sm:text-sm font-black text-slate-900 truncate">
                          {selectedVessel?.name} ({selectedVessel?.regNumber})
                        </span>
                        <span className="text-[10px] font-bold text-blue-700 shrink-0">Tàu phụ trách</span>
                      </div>
                    ) : (
                      <select
                        value={selectedVesselId}
                        onChange={(e) => setSelectedVesselId(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs font-extrabold text-slate-900 border border-slate-300 rounded-lg bg-white focus:border-blue-600"
                      >
                        {selectableVessels.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name} ({v.regNumber}) · {v.maxPassengers} khách · {v.maxCargoTons}T
                          </option>
                        ))}
                      </select>
                    )}

                    {selectedVessel && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-600 tabular-nums">
                        <span>
                          Hô hiệu: <strong className="font-mono text-slate-800">{selectedVessel.callSign || selectedVessel.regNumber}</strong>
                        </span>
                        <span>
                          Hạn ĐK:{' '}
                          <strong className={selectedVessel.registryExpireDate < todayIso ? 'text-red-600' : 'text-slate-800'}>
                            {selectedVessel.registryExpireDate}
                          </strong>
                        </span>
                        <span>
                          Dung tích: <strong className="text-slate-800">{selectedVessel.grossTonnage || 6}GT / {selectedVessel.netTonnage || 3}NT</strong>
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Khối 2: Tuyến hành trình & Số chuyến */}
                  <div className="p-2.5 sm:p-3 bg-white rounded-xl border border-slate-200 space-y-2">
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                      <div className="sm:col-span-9">
                        <label className="block font-extrabold text-[#07244d] text-xs mb-1">
                          2. Tuyến hành trình (*)
                        </label>
                        <select
                          value={selectedRouteId}
                          onChange={(e) => {
                            setSelectedRouteId(e.target.value);
                            const r = routes.find((item) => item.id === e.target.value);
                            if (r) {
                              setDeparturePortId(r.fromPortId);
                              setArrivalPortId(r.toPortId);
                            }
                          }}
                          className="w-full px-2.5 py-1.5 text-xs font-bold border border-slate-300 rounded-lg bg-white"
                        >
                          {routes.map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name} ({r.distanceNauticalMiles} HL ~ {r.normalDurationMinutes}p)
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="sm:col-span-3">
                        <label className="block font-extrabold text-[#07244d] text-xs mb-1">
                          Chuyến/ngày (*)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={20}
                          value={tripSeqOfDay}
                          onChange={(e) => setTripSeqOfDay(Math.max(1, parseInt(e.target.value) || 1))}
                          className="w-full px-2.5 py-1.5 text-xs font-bold border border-slate-300 rounded-lg bg-white tabular-nums"
                        />
                      </div>
                    </div>
                    <p className="text-[11px] text-slate-600 truncate">
                      Cảng đi: <strong className="text-slate-900">{ports.find((p) => p.id === departurePortId)?.name || repository.getPortDisplayName(departurePortId)}</strong>
                      {' → '}
                      Cảng đích: <strong className="text-slate-900">{ports.find((p) => p.id === arrivalPortId)?.name || repository.getPortDisplayName(arrivalPortId)}</strong>
                    </p>
                  </div>

                  {/* Khối 3: Thời gian dự kiến rời bến */}
                  <div
                    className={`p-2.5 sm:p-3 rounded-xl border space-y-2 ${
                      departureValidation.isTooSoon
                        ? 'bg-rose-50 border-rose-300'
                        : 'bg-[#f4f8ff] border-[#cfe0f5]'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="font-extrabold text-[#07244d] text-xs">
                        3. Thời gian dự kiến rời bến (*)
                      </span>
                      {departureValidation.isTooSoon ? (
                        <span className="text-[10.5px] font-extrabold text-rose-700 inline-flex items-center gap-1">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>Cần ≥ hiện tại + 30p</span>
                        </span>
                      ) : (
                        <span className="text-[10.5px] font-bold text-emerald-700 inline-flex items-center gap-1 tabular-nums">
                          <Check className="w-3.5 h-3.5 shrink-0" />
                          <span>{departureHour}:{departureMinute} · {formatDate(departureDate)}</span>
                        </span>
                      )}
                    </div>

                    <div className="grid grid-cols-12 gap-1.5">
                      <div className="col-span-6 sm:col-span-6">
                        <input
                          type="date"
                          aria-label="Ngày rời bến"
                          value={departureDate}
                          onChange={(e) => setDepartureDate(e.target.value)}
                          className={`w-full px-2 py-1.5 text-xs font-bold border rounded-lg bg-white tabular-nums ${
                            departureValidation.isTooSoon
                              ? 'border-rose-400 focus:ring-rose-500'
                              : 'border-slate-300 focus:ring-blue-500'
                          }`}
                        />
                      </div>
                      <div className="col-span-3">
                        <select
                          aria-label="Giờ rời bến"
                          value={departureHour}
                          onChange={(e) => setDepartureHour(e.target.value)}
                          className={`w-full px-2 py-1.5 text-xs font-bold border rounded-lg bg-white tabular-nums ${
                            departureValidation.isTooSoon
                              ? 'border-rose-400 focus:ring-rose-500'
                              : 'border-slate-300 focus:ring-blue-500'
                          }`}
                        >
                          {Array.from({ length: 24 }).map((_, i) => {
                            const h = String(i).padStart(2, '0');
                            return <option key={h} value={h}>{h}h</option>;
                          })}
                        </select>
                      </div>
                      <div className="col-span-3">
                        <select
                          aria-label="Phút rời bến"
                          value={departureMinute}
                          onChange={(e) => setDepartureMinute(e.target.value)}
                          className={`w-full px-2 py-1.5 text-xs font-bold border rounded-lg bg-white tabular-nums ${
                            departureValidation.isTooSoon
                              ? 'border-rose-400 focus:ring-rose-500'
                              : 'border-slate-300 focus:ring-blue-500'
                          }`}
                        >
                          {['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55'].map((m) => (
                            <option key={m} value={m}>{m}p</option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {departureValidation.isTooSoon && (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[10.5px] text-rose-800">
                          Sớm nhất từ: <strong>{departureValidation.minTimeString}</strong>
                        </span>
                        <button
                          type="button"
                          onClick={handleSetQuickValidTime}
                          className="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-[11px] font-bold transition cursor-pointer inline-flex items-center gap-1"
                        >
                          <Clock className="w-3 h-3" />
                          <span>Đặt +45 phút</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Khối 4: Người làm thủ tục, Cầu bến & Mớn nước */}
                  <div className="p-2.5 sm:p-3 bg-white rounded-xl border border-slate-200 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="text-xs text-slate-700 truncate">
                        <strong className="text-[#07244d]">4. Người khai:</strong>{' '}
                        <strong className="text-blue-950">{declarantName || currentUser.fullName}</strong>
                        {(declarantPhone || currentUser.phone) && (
                          <span className="font-mono text-[11px] text-slate-600"> · {declarantPhone || currentUser.phone}</span>
                        )}
                      </span>
                      <label className="inline-flex items-center gap-1 cursor-pointer text-[11px] font-bold text-blue-700 hover:text-blue-900 shrink-0">
                        <input
                          type="checkbox"
                          checked={declaredByStaff}
                          onChange={(e) => setDeclaredByStaff(e.target.checked)}
                          className="rounded text-blue-600 focus:ring-blue-500 w-3.5 h-3.5"
                        />
                        <span>BQL khai thay</span>
                      </label>
                    </div>

                    {declaredByStaff && (
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 pt-1.5 border-t border-slate-200">
                        <input
                          type="text"
                          value={declarantName}
                          onChange={(e) => setDeclarantName(e.target.value)}
                          placeholder="Họ tên cán bộ"
                          className="w-full px-2 py-1 text-xs font-bold border border-slate-300 rounded-lg bg-white"
                        />
                        <input
                          type="text"
                          value={declarantPhone}
                          onChange={(e) => setDeclarantPhone(e.target.value)}
                          placeholder="SĐT cán bộ"
                          className="w-full px-2 py-1 text-xs font-semibold border border-slate-300 rounded-lg bg-white font-mono"
                        />
                        <input
                          type="text"
                          value={staffReason}
                          onChange={(e) => setStaffReason(e.target.value)}
                          placeholder="Lý do khai thay..."
                          className="w-full px-2 py-1 text-xs border border-amber-300 rounded-lg bg-amber-50 text-slate-800"
                        />
                      </div>
                    )}

                    <div className="grid grid-cols-12 gap-1.5 pt-1 border-t border-slate-100">
                      <div className="col-span-6">
                        <label className="block text-[10px] font-bold text-slate-600 mb-0.5">Vị trí cầu bến</label>
                        <input
                          type="text"
                          value={berthLocation}
                          onChange={(e) => setBerthLocation(e.target.value)}
                          placeholder="VD: Cầu số 1..."
                          className="w-full px-2 py-1 text-xs border border-slate-300 rounded-lg bg-white"
                        />
                      </div>
                      <div className="col-span-3">
                        <label className="block text-[10px] font-bold text-slate-600 mb-0.5">Mớn mũi (m)</label>
                        <input
                          type="number"
                          step="0.05"
                          value={draftForward}
                          onChange={(e) => setDraftForward(parseFloat(e.target.value) || 0.6)}
                          className="w-full px-2 py-1 text-xs font-bold border border-slate-300 rounded-lg bg-white tabular-nums"
                        />
                      </div>
                      <div className="col-span-3">
                        <label className="block text-[10px] font-bold text-slate-600 mb-0.5">Mớn lái (m)</label>
                        <input
                          type="number"
                          step="0.05"
                          value={draftAft}
                          onChange={(e) => setDraftAft(parseFloat(e.target.value) || 0.9)}
                          className="w-full px-2 py-1 text-xs font-bold border border-slate-300 rounded-lg bg-white tabular-nums"
                        />
                      </div>
                    </div>

                    {!showImoInput ? (
                      <button
                        type="button"
                        onClick={() => setShowImoInput(true)}
                        className="text-[10.5px] font-semibold text-blue-700 hover:underline cursor-pointer"
                      >
                        + Nhập số IMO (nếu có)
                      </button>
                    ) : (
                      <div className="flex items-center gap-2">
                        <span className="text-[10.5px] font-semibold text-slate-600 shrink-0">Số IMO:</span>
                        <input
                          type="text"
                          value={imoNumber}
                          onChange={(e) => setImoNumber(e.target.value)}
                          placeholder="VD: 9876543"
                          className="flex-1 px-2 py-1 text-xs border border-slate-300 rounded-lg bg-white font-mono"
                        />
                      </div>
                    )}
                  </div>
                </div>
              ) : (
              /* Bảng danh sách thông tin chung với màu nền chẵn / lẻ */
              <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
                <div className="md:overflow-x-auto">
                  <table className="w-full md:min-w-[760px] text-left text-xs border-collapse block md:table">
                    <thead className="hidden md:table-header-group bg-[#d9e8fc] text-[#07244d] text-[11px] font-extrabold border-b border-[#bdd5f6]">
                      <tr>
                        <th className="py-3 px-3 w-12 text-center">STT</th>
                        <th className="py-3 px-3 w-[25%]">Hạng mục kê khai</th>
                        <th className="py-3 px-3">Nội dung khai báo</th>
                        <th className="py-3 px-3 w-[30%]">Thông tin đối chiếu / Ghi chú</th>
                      </tr>
                    </thead>
                    <tbody className="block md:table-row-group divide-y divide-slate-200">
                      {/* Dòng 1 (lẻ) - Người làm thủ tục */}
                      <tr className="block md:table-row p-3.5 md:p-0 space-y-2.5 md:space-y-0 bg-white hover:bg-blue-50/70 transition-colors">
                        <td className="hidden md:table-cell py-3.5 px-3 text-center font-semibold text-slate-500 tabular-nums align-top">
                          1
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top">
                          <p className="font-bold text-slate-900 flex items-center gap-1.5 md:block">
                            <span className="md:hidden inline-flex items-center justify-center w-5 h-5 rounded-full bg-blue-100 text-blue-800 text-[10px] font-black shrink-0 tabular-nums">1</span>
                            <span>Người làm thủ tục</span>
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">Khai trực tiếp hoặc khai thay</p>
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-bold text-slate-800 break-words">
                              <strong className="text-blue-950">{declarantName || currentUser.fullName}</strong>
                              <span className="mx-1.5 text-slate-400" aria-hidden="true">·</span>
                              <span className="font-mono text-slate-700">{declarantPhone || currentUser.phone}</span>
                            </span>
                            <label className="inline-flex items-center gap-1.5 cursor-pointer text-xs font-bold text-blue-700 hover:text-blue-900">
                              <input
                                type="checkbox"
                                checked={declaredByStaff}
                                onChange={(e) => setDeclaredByStaff(e.target.checked)}
                                className="rounded text-blue-600 focus:ring-blue-500 w-3.5 h-3.5"
                              />
                              <span>Ban QL Cảng khai thay</span>
                            </label>
                          </div>

                          {declaredByStaff && (
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-slate-200">
                              <div>
                                <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">
                                  Họ tên cán bộ khai thay:
                                </label>
                                <input
                                  type="text"
                                  value={declarantName}
                                  onChange={(e) => setDeclarantName(e.target.value)}
                                  className="w-full px-2.5 py-1.5 text-xs font-bold border border-slate-300 rounded-lg bg-white"
                                />
                              </div>
                              <div>
                                <label className="block text-[11px] font-semibold text-slate-700 mb-0.5">
                                  SĐT cán bộ:
                                </label>
                                <input
                                  type="text"
                                  value={declarantPhone}
                                  onChange={(e) => setDeclarantPhone(e.target.value)}
                                  className="w-full px-2.5 py-1.5 text-xs font-semibold border border-slate-300 rounded-lg bg-white font-mono"
                                />
                              </div>
                              <div>
                                <label className="block text-[11px] font-semibold text-amber-800 mb-0.5">
                                  Lý do khai thay:
                                </label>
                                <input
                                  type="text"
                                  value={staffReason}
                                  onChange={(e) => setStaffReason(e.target.value)}
                                  placeholder="Thuyền trưởng ủy quyền..."
                                  className="w-full px-2.5 py-1.5 text-xs border border-amber-300 rounded-lg bg-amber-50 text-slate-800"
                                />
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="block md:table-cell pt-2 md:py-3.5 md:px-3 border-t border-slate-200/70 md:border-t-0 align-top text-[11px] text-slate-600">
                          {declaredByStaff
                            ? 'Hồ sơ ghi nhận cán bộ Ban Quản lý Cảng thực hiện kê khai thay.'
                            : 'Tự động điền theo tài khoản đang đăng nhập.'}
                        </td>
                      </tr>

                      {/* Dòng 2 (chẵn) - Phương tiện VR-SB */}
                      <tr className="block md:table-row p-3.5 md:p-0 space-y-2.5 md:space-y-0 bg-[#eaf2fc] hover:bg-[#dceafb] transition-colors">
                        <td className="hidden md:table-cell py-3.5 px-3 text-center font-semibold text-slate-500 tabular-nums align-top">
                          2
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top">
                          <p className="font-bold text-slate-900 flex items-center gap-1.5 md:block">
                            <span className="md:hidden inline-flex items-center justify-center w-5 h-5 rounded-full bg-blue-200/80 text-blue-900 text-[10px] font-black shrink-0 tabular-nums">2</span>
                            <span>Phương tiện VR-SB (*)</span>
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">Tàu thực hiện chuyến đi</p>
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top">
                          {selectableVessels.length === 0 ? (
                            <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl space-y-2">
                              <p className="text-xs font-bold text-amber-900">
                                Chưa có phương tiện nào trong danh mục.
                              </p>
                              <p className="text-[11px] text-amber-800">
                                Vui lòng thêm phương tiện (tàu) trong Danh mục Phương tiện trước khi kê khai hồ sơ chuyến.
                              </p>
                              <button
                                type="button"
                                onClick={() => onNavigate('vessels')}
                                className="w-full sm:w-auto px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-lg transition cursor-pointer"
                              >
                                Mở Danh mục Phương tiện
                              </button>
                            </div>
                          ) : currentUser.role === 'CAPTAIN' && selectableVessels.length <= 1 ? (
                            <div className="flex items-center justify-between gap-2 px-3 py-2 bg-white border border-blue-300 rounded-xl">
                              <div className="min-w-0">
                                <p className="text-sm font-black text-slate-900 break-words">
                                  {selectedVessel?.name} ({selectedVessel?.regNumber})
                                </p>
                                <p className="text-[11px] text-blue-700 font-semibold">
                                  Phương tiện phụ trách theo tài khoản Chủ tàu / Thuyền trưởng
                                </p>
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-1.5">
                              <select
                                value={selectedVesselId}
                                onChange={(e) => setSelectedVesselId(e.target.value)}
                                className="w-full px-3 py-2 text-xs sm:text-sm font-extrabold text-slate-900 border border-slate-300 rounded-xl bg-white focus:border-blue-600"
                              >
                                {selectableVessels.map((v) => (
                                  <option key={v.id} value={v.id}>
                                    {v.name} ({v.regNumber}) · {v.maxPassengers} khách · {v.maxCargoTons} tấn
                                  </option>
                                ))}
                              </select>
                              {currentUser.role === 'CAPTAIN' && (
                                <p className="text-[11px] text-blue-700 font-semibold">
                                  Chủ tàu sở hữu {selectableVessels.length} phương tiện — chọn tàu cần đăng ký xuất bến
                                </p>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="block md:table-cell pt-2 md:py-3.5 md:px-3 border-t border-blue-200/70 md:border-t-0 align-top text-[11px] text-slate-700 space-y-1 tabular-nums">
                          {selectedVessel && (
                            <>
                              <p>
                                Số hiệu / Hô hiệu: <strong className="font-mono text-slate-900">{selectedVessel.regNumber}</strong> ({selectedVessel.callSign || 'QNG 0237'}) · <strong>VIỆT NAM</strong>
                              </p>
                              <p>
                                Sức chở: <strong className="text-blue-900">{selectedVessel.maxPassengers} khách</strong> · Tải trọng: <strong className="text-blue-900">{selectedVessel.maxCargoTons} tấn</strong>
                              </p>
                              <p>
                                Hạn đăng kiểm:{' '}
                                <strong className={selectedVessel.registryExpireDate < todayIso ? 'text-red-600' : 'text-slate-900'}>
                                  {selectedVessel.registryExpireDate}
                                </strong>
                              </p>
                              <p className="text-slate-600">
                                Chủ tàu: <strong className="text-slate-800">{selectedVessel.ownerName}</strong> ({selectedVessel.ownerPhone})
                              </p>
                            </>
                          )}
                        </td>
                      </tr>

                      {/* Dòng 3 (lẻ) - Số chuyến trong ngày */}
                      <tr className="block md:table-row p-3.5 md:p-0 space-y-2.5 md:space-y-0 bg-white hover:bg-blue-50/70 transition-colors">
                        <td className="hidden md:table-cell py-3.5 px-3 text-center font-semibold text-slate-500 tabular-nums align-top">
                          3
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top">
                          <p className="font-bold text-slate-900 flex items-center gap-1.5 md:block">
                            <span className="md:hidden inline-flex items-center justify-center w-5 h-5 rounded-full bg-blue-100 text-blue-800 text-[10px] font-black shrink-0 tabular-nums">3</span>
                            <span>Số chuyến trong ngày (*)</span>
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">Thứ tự chuyến xuất/nhập bến</p>
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top">
                          <input
                            type="number"
                            min={1}
                            max={20}
                            value={tripSeqOfDay}
                            onChange={(e) => setTripSeqOfDay(Math.max(1, parseInt(e.target.value) || 1))}
                            className="w-full sm:w-36 px-3 py-2 text-xs sm:text-sm font-bold border border-slate-300 rounded-xl bg-white tabular-nums"
                          />
                        </td>
                        <td className="block md:table-cell pt-2 md:py-3.5 md:px-3 border-t border-slate-200/70 md:border-t-0 align-top text-[11px] text-slate-600">
                          Số thứ tự chuyến trong ngày của tàu ({movementType === 'DEPARTURE' ? 'Lượt rời bến' : 'Lượt đến bến'}).
                        </td>
                      </tr>

                      {/* Dòng 4 (chẵn) - Vị trí cầu bến & Số IMO */}
                      <tr className="block md:table-row p-3.5 md:p-0 space-y-2.5 md:space-y-0 bg-[#eaf2fc] hover:bg-[#dceafb] transition-colors">
                        <td className="hidden md:table-cell py-3.5 px-3 text-center font-semibold text-slate-500 tabular-nums align-top">
                          4
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top">
                          <p className="font-bold text-slate-900 flex items-center gap-1.5 md:block">
                            <span className="md:hidden inline-flex items-center justify-center w-5 h-5 rounded-full bg-blue-200/80 text-blue-900 text-[10px] font-black shrink-0 tabular-nums">4</span>
                            <span>Vị trí tại cảng / Cầu bến</span>
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">Cầu cảng neo đậu &amp; số IMO</p>
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top space-y-2">
                          <input
                            type="text"
                            value={berthLocation}
                            onChange={(e) => setBerthLocation(e.target.value)}
                            className="w-full px-3 py-2 text-xs sm:text-sm border border-slate-300 rounded-xl bg-white"
                          />
                          {!showImoInput ? (
                            <button
                              type="button"
                              onClick={() => setShowImoInput(true)}
                              className="text-[11px] font-semibold text-blue-700 hover:underline cursor-pointer"
                            >
                              + Nhập số IMO (nếu có)
                            </button>
                          ) : (
                            <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-2">
                              <span className="text-[11px] font-semibold text-slate-600 shrink-0">Số IMO:</span>
                              <input
                                type="text"
                                value={imoNumber}
                                onChange={(e) => setImoNumber(e.target.value)}
                                placeholder="VD: 9876543"
                                className="w-full sm:flex-1 px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white font-mono"
                              />
                            </div>
                          )}
                        </td>
                        <td className="block md:table-cell pt-2 md:py-3.5 md:px-3 border-t border-blue-200/70 md:border-t-0 align-top text-[11px] text-slate-600">
                          Phương tiện nội địa ẩn số IMO mặc định; bấm mở rộng nếu tàu có số IMO.
                        </td>
                      </tr>

                      {/* Dòng 5 (lẻ) - Tuyến hành trình & Cảng đi / đích */}
                      <tr className="block md:table-row p-3.5 md:p-0 space-y-2.5 md:space-y-0 bg-white hover:bg-blue-50/70 transition-colors">
                        <td className="hidden md:table-cell py-3.5 px-3 text-center font-semibold text-slate-500 tabular-nums align-top">
                          5
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top">
                          <p className="font-bold text-slate-900 flex items-center gap-1.5 md:block">
                            <span className="md:hidden inline-flex items-center justify-center w-5 h-5 rounded-full bg-blue-100 text-blue-800 text-[10px] font-black shrink-0 tabular-nums">5</span>
                            <span>Tuyến hành trình (*)</span>
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">Cảng rời &amp; cảng đích</p>
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top">
                          <select
                            value={selectedRouteId}
                            onChange={(e) => {
                              setSelectedRouteId(e.target.value);
                              const r = routes.find((item) => item.id === e.target.value);
                              if (r) {
                                setDeparturePortId(r.fromPortId);
                                setArrivalPortId(r.toPortId);
                              }
                            }}
                            className="w-full px-3 py-2 text-xs sm:text-sm font-bold border border-slate-300 rounded-xl bg-white"
                          >
                            {routes.map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.name} ({r.distanceNauticalMiles} hải lý ~ {r.normalDurationMinutes} phút)
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="block md:table-cell pt-2 md:py-3.5 md:px-3 border-t border-slate-200/70 md:border-t-0 align-top text-[11px] text-slate-700 space-y-1">
                          <p>
                            Cảng đi: <strong className="text-slate-900">{ports.find((p) => p.id === departurePortId)?.name || repository.getPortDisplayName(departurePortId)}</strong>
                          </p>
                          <p>
                            Cảng đích: <strong className="text-slate-900">{ports.find((p) => p.id === arrivalPortId)?.name || repository.getPortDisplayName(arrivalPortId)}</strong>
                          </p>
                        </td>
                      </tr>

                      {/* Dòng 6 (chẵn) - Thời gian dự kiến rời bến */}
                      <tr
                        className={
                          departureValidation.isTooSoon
                            ? 'block md:table-row p-3.5 md:p-0 space-y-2.5 md:space-y-0 bg-rose-100/75 hover:bg-rose-100 border-l-4 border-l-rose-500 transition-colors'
                            : 'block md:table-row p-3.5 md:p-0 space-y-2.5 md:space-y-0 bg-[#eaf2fc] hover:bg-[#dceafb] transition-colors'
                        }
                      >
                        <td className="hidden md:table-cell py-3.5 px-3 text-center font-semibold text-slate-500 tabular-nums align-top">
                          6
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top">
                          <p className="font-bold text-slate-900 flex items-center gap-1.5 md:block">
                            <span className="md:hidden inline-flex items-center justify-center w-5 h-5 rounded-full bg-blue-200/80 text-blue-900 text-[10px] font-black shrink-0 tabular-nums">6</span>
                            <span>Thời gian dự kiến rời bến (*)</span>
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">Tối thiểu sau hiện tại 30 phút</p>
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top space-y-2">
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                            <div className="col-span-2 sm:col-span-1">
                              <label className="block text-[10px] text-slate-600 font-bold mb-1">Ngày</label>
                              <input
                                type="date"
                                value={departureDate}
                                onChange={(e) => setDepartureDate(e.target.value)}
                                className={`w-full px-2.5 py-2 text-xs font-bold border rounded-xl bg-white tabular-nums ${
                                  departureValidation.isTooSoon
                                    ? 'border-rose-400 focus:ring-rose-500'
                                    : 'border-slate-300 focus:ring-blue-500'
                                }`}
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-slate-600 font-bold mb-1">Giờ (00–23)</label>
                              <select
                                value={departureHour}
                                onChange={(e) => setDepartureHour(e.target.value)}
                                className={`w-full px-2.5 py-2 text-xs font-bold border rounded-xl bg-white tabular-nums ${
                                  departureValidation.isTooSoon
                                    ? 'border-rose-400 focus:ring-rose-500'
                                    : 'border-slate-300 focus:ring-blue-500'
                                }`}
                              >
                                {Array.from({ length: 24 }).map((_, i) => {
                                  const h = String(i).padStart(2, '0');
                                  return <option key={h} value={h}>{h} giờ</option>;
                                })}
                              </select>
                            </div>
                            <div>
                              <label className="block text-[10px] text-slate-600 font-bold mb-1">Phút (00–59)</label>
                              <select
                                value={departureMinute}
                                onChange={(e) => setDepartureMinute(e.target.value)}
                                className={`w-full px-2.5 py-2 text-xs font-bold border rounded-xl bg-white tabular-nums ${
                                  departureValidation.isTooSoon
                                    ? 'border-rose-400 focus:ring-rose-500'
                                    : 'border-slate-300 focus:ring-blue-500'
                                }`}
                              >
                                {['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55'].map((m) => (
                                  <option key={m} value={m}>{m} phút</option>
                                ))}
                              </select>
                            </div>
                          </div>

                          {departureValidation.isTooSoon && (
                            <button
                              type="button"
                              onClick={handleSetQuickValidTime}
                              className="w-full sm:w-auto justify-center px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-[11px] font-bold transition cursor-pointer inline-flex items-center gap-1.5"
                            >
                              <Clock className="w-3.5 h-3.5" />
                              <span>Đặt giờ hợp lệ nhanh (+45 phút)</span>
                            </button>
                          )}
                        </td>
                        <td className="block md:table-cell pt-2 md:py-3.5 md:px-3 border-t border-blue-200/70 md:border-t-0 align-top text-[11px] space-y-1 tabular-nums">
                          {departureValidation.isTooSoon ? (
                            <>
                              <p className="font-extrabold text-rose-700 inline-flex items-center gap-1">
                                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                <span>Nhỏ hơn hiện tại + 30 phút</span>
                              </p>
                              <p className="text-rose-800 leading-relaxed">
                                Sớm nhất cho phép từ: <strong className="underline">{departureValidation.minTimeString}</strong>.
                              </p>
                            </>
                          ) : (
                            <>
                              <p className="font-bold text-emerald-700 inline-flex items-center gap-1">
                                <Check className="w-3.5 h-3.5 shrink-0" />
                                <span>Hợp lệ (≥ hiện tại + 30 phút)</span>
                              </p>
                              <p className="text-slate-700">
                                Giờ chọn:{' '}
                                <strong className="text-blue-950">
                                  {departureHour}:{departureMinute} ngày {formatDate(departureDate)}
                                </strong>
                              </p>
                            </>
                          )}
                        </td>
                      </tr>

                      {/* Dòng 7 (lẻ) - Mớn nước & Dung tích */}
                      <tr className="block md:table-row p-3.5 md:p-0 space-y-2.5 md:space-y-0 bg-white hover:bg-blue-50/70 transition-colors">
                        <td className="hidden md:table-cell py-3.5 px-3 text-center font-semibold text-slate-500 tabular-nums align-top">
                          7
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top">
                          <p className="font-bold text-slate-900 flex items-center gap-1.5 md:block">
                            <span className="md:hidden inline-flex items-center justify-center w-5 h-5 rounded-full bg-blue-100 text-blue-800 text-[10px] font-black shrink-0 tabular-nums">7</span>
                            <span>Mớn nước thực tế trước rời bến</span>
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">Thông số kỹ thuật tàu</p>
                        </td>
                        <td className="block md:table-cell md:py-3.5 md:px-3 align-top">
                          <div className="grid grid-cols-2 gap-2.5 sm:gap-3 w-full md:max-w-md">
                            <div>
                              <label className="block text-[10px] text-slate-600 font-bold mb-1">Mớn nước mũi (m)</label>
                              <input
                                type="number"
                                step="0.05"
                                value={draftForward}
                                onChange={(e) => setDraftForward(parseFloat(e.target.value) || 0.6)}
                                className="w-full px-2.5 py-1.5 text-xs font-bold border border-slate-300 rounded-lg bg-white tabular-nums"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] text-slate-600 font-bold mb-1">Mớn nước lái (m)</label>
                              <input
                                type="number"
                                step="0.05"
                                value={draftAft}
                                onChange={(e) => setDraftAft(parseFloat(e.target.value) || 0.9)}
                                className="w-full px-2.5 py-1.5 text-xs font-bold border border-slate-300 rounded-lg bg-white tabular-nums"
                              />
                            </div>
                          </div>
                        </td>
                        <td className="block md:table-cell pt-2 md:py-3.5 md:px-3 border-t border-slate-200/70 md:border-t-0 align-top text-[11px] text-slate-700 space-y-1 tabular-nums">
                          <p>
                            Dung tích toàn phần: <strong className="text-slate-900">{selectedVessel?.grossTonnage || 6} GT</strong>
                          </p>
                          <p>
                            Dung tích có ích: <strong className="text-slate-900">{selectedVessel?.netTonnage || 3} NT</strong>
                          </p>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
              )}
            </div>
          )}

      {/* BƯỚC 2: THUYỀN VIÊN (DANH SÁCH THUYỀN VIÊN) */}
      {currentStep === 2 && (() => {
        const readyCrewCertCount = crewCertChecks.filter((c) => !c.requiresStep5Upload).length;
        const missingCrewCertCount = missingOrExpiredCrewCerts.length;

        return (
        <div className={isCaptain ? 'space-y-2.5' : 'space-y-5'}>
          {/* Tiêu đề & Thao tác nhanh */}
          <div
            className={`border-b border-slate-200 ${
              isCaptain ? 'pb-2' : 'pb-3'
            } flex items-center justify-between flex-wrap gap-2`}
          >
            <div>
              <h2
                className={`${
                  isCaptain ? 'text-sm sm:text-base' : 'text-base'
                } font-extrabold text-slate-900 flex items-center gap-1.5`}
              >
                <Users className={`${isCaptain ? 'w-4 h-4' : 'w-5 h-5'} text-blue-600 shrink-0`} />
                Bước 2: Danh sách thuyền viên trực ca
              </h2>
              <p className={`${isCaptain ? 'text-[11px]' : 'text-xs'} text-slate-500 mt-0.5 tabular-nums`}>
                Định biên tối thiểu <strong className="text-slate-800">{selectedVessel?.minCrew || 3} người</strong>
                {!isCaptain && (
                  <>
                    <span className="mx-1.5" aria-hidden="true">·</span>
                    <span>Chứng chỉ đã lưu còn hiệu lực được tự động đọc lại</span>
                  </>
                )}
              </p>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={handleCopyCrewFromPrevious}
                className={`${
                  isCaptain ? 'px-2.5 py-1 text-[11px] rounded-lg' : 'px-3 py-1.5 text-xs rounded-xl'
                } font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 inline-flex items-center gap-1 transition cursor-pointer whitespace-nowrap shrink-0`}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{isCaptain ? 'Đội ngũ chuyến trước' : 'Lấy đội ngũ chuyến trước'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setCrewMembers([
                    ...crewMembers,
                    {
                      crewId: `TEMP-${Date.now()}`,
                      fullName: '',
                      positionTitle: 'Thủy thủ',
                      certNumber: 'CC-VR-SB-TẠM',
                      certExpireDate: '2028-01-01',
                      nationality: 'Việt Nam',
                      birthDate: '1995',
                      birthPlace: 'Quảng Ngãi',
                      passportNumber: '',
                      isTemporary: true,
                    },
                  ]);
                }}
                className={`${
                  isCaptain ? 'px-2.5 py-1 text-[11px] rounded-lg' : 'px-3 py-1.5 text-xs rounded-xl'
                } font-bold bg-[#072b61] hover:bg-[#0c4a9c] text-white inline-flex items-center gap-1 transition cursor-pointer whitespace-nowrap shrink-0`}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Thêm thuyền viên</span>
              </button>
            </div>
          </div>

          {/* Thông báo lỗi trực tiếp tại Bước 2 cho tài khoản chủ tàu nếu có chứng chỉ không còn trên máy chủ */}
          {isCaptain && missingServerDocsInfo.hasStep2Missing && (
            <div className="p-2.5 sm:p-3 rounded-xl bg-red-50 border border-red-300 text-red-950 space-y-2 text-xs">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1">
                  <p className="font-extrabold text-red-900">
                    Lỗi tệp chứng chỉ ({missingServerDocsInfo.crewMissingItems.length} thuyền viên):{' '}
                    {FILE_NOT_FOUND_ON_SERVER_MESSAGE}
                  </p>
                  <p className="text-[11px] text-red-800 mt-0.5 leading-snug">
                    Vui lòng bấm <strong>Tải lại ngay</strong> bên dưới (hoặc ở từng thẻ thuyền viên) để bổ sung ảnh/PDF chứng chỉ chuyên môn hợp lệ.
                  </p>
                </div>
              </div>
              <div className="flex flex-col gap-1.5 pl-0 sm:pl-6">
                {missingServerDocsInfo.crewMissingItems.map((item) => {
                  const isUploadingItem = Boolean(item.crewId && uploadingCrewCertId === item.crewId);
                  return (
                    <div
                      key={item.key}
                      className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-white border border-red-200"
                    >
                      <div className="min-w-0 flex-1 text-[11px] leading-snug">
                        <span className="font-extrabold text-slate-900">
                          {item.positionTitle} — {item.fullName}
                        </span>
                        <span className="mx-1.5 text-slate-400">·</span>
                        <span className="font-mono text-red-700 break-all">{item.fileName}</span>
                      </div>
                      {item.crewId && (
                        <button
                          type="button"
                          disabled={isUploadingItem}
                          onClick={() => triggerCrewCertUpload(item.crewId)}
                          className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white font-extrabold text-[11px] inline-flex items-center gap-1 cursor-pointer transition disabled:opacity-60 whitespace-nowrap shrink-0"
                        >
                          {isUploadingItem ? (
                            <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                          ) : (
                            <Upload className="w-3 h-3 shrink-0" />
                          )}
                          <span>{isUploadingItem ? 'Đang tải...' : 'Tải lại ngay'}</span>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Thanh chọn Thuyền trưởng chỉ huy trực ca (cho phép điều động đa tàu, chặn trùng khung ngày/giờ xuất bến) */}
          <div
            className={`${
              isCaptain ? 'p-2.5 rounded-xl space-y-1.5' : 'p-3.5 rounded-2xl space-y-2.5'
            } bg-blue-50/70 border border-blue-200 text-xs`}
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="font-extrabold text-slate-900">
                  Thuyền trưởng chỉ huy trực ca (*)
                </p>
                {!isCaptain && (
                  <p className="text-[11px] text-blue-800 font-medium mt-0.5">
                    Thuyền trưởng có thể đi nhiều tàu, chỉ chặn nếu trùng khoảng ngày, giờ xuất bến/hành trình
                  </p>
                )}
                {currentScheduleWindow && (
                  <p className="text-[11px] text-slate-600 font-semibold mt-0.5 tabular-nums">
                    Khung giờ chuyến: <strong className="text-blue-900">{currentScheduleWindow.windowLabel}</strong>
                  </p>
                )}
              </div>

              {(() => {
                const allCaptains = crewCatalog.filter(
                  (c) =>
                    c.position === 'CAPTAIN' ||
                    normalizeVietnameseText(c.positionTitle || '').includes('thuyen truong')
                );

                const captainOptions = allCaptains.map((c) => {
                  const assignedVessel = vessels.find((v) => v.id === c.assignedVesselId);
                  const conflicts = captainConflictsById.get(c.id) || [];
                  const details = [
                    assignedVessel ? `Tàu thường trực: ${assignedVessel.name}` : '',
                    c.phone ? `SĐT: ${c.phone}` : '',
                    `Bằng: ${c.certNumber}`,
                    `Hạn: ${c.certExpireDate}`,
                  ]
                    .filter(Boolean)
                    .join(' · ');

                  return {
                    value: c.id,
                    label: c.fullName,
                    sublabel:
                      conflicts.length > 0
                        ? `${details} · Trùng: ${conflicts[0].vesselName} (${conflicts[0].tripNumber})`
                        : details,
                    badgeText: conflicts.length > 0 ? 'TRÙNG LỊCH' : undefined,
                    badgeTone: conflicts.length > 0 ? ('danger' as const) : undefined,
                    searchText: c.fullName,
                  };
                });

                return (
                  <div className="w-full min-w-0 sm:max-w-xl">
                    <SearchableCrewSelect
                      value={allCaptains.some((c) => c.id === selectedCaptainId) ? selectedCaptainId : ''}
                      options={captainOptions}
                      placeholder={`-- Chọn Thuyền trưởng (${allCaptains.length}) --`}
                      searchPlaceholder="Tìm thuyền trưởng theo tên..."
                      emptyText="Không tìm thấy thuyền trưởng phù hợp"
                      title="Chọn Thuyền trưởng từ danh bạ"
                      triggerClassName={`px-3 py-2 text-xs font-bold border rounded-xl bg-white focus:border-blue-600 ${
                        selectedCaptainActiveConflicts.length > 0
                          ? 'border-red-400 ring-2 ring-red-200 text-red-900'
                          : 'border-blue-300 text-slate-900'
                      }`}
                      onChange={(nextId) => {
                        setSelectedCaptainId(nextId);
                        const capt = allCaptains.find((c) => c.id === nextId);
                        if (!capt) return;
                        setCrewMembers((prev) => {
                          const captainIdx = prev.findIndex((m) =>
                            normalizeVietnameseText(m.positionTitle || '').includes('thuyen truong')
                          );
                          const updatedCaptainRow = {
                            crewId: capt.id,
                            fullName: capt.fullName,
                            positionTitle: 'Thuyền trưởng',
                            certNumber: capt.certNumber,
                            certExpireDate: capt.certExpireDate,
                            nationality: capt.nationality || 'Việt Nam',
                            birthDate: capt.birthDate || '1980',
                            birthPlace: capt.birthPlace || 'Lý Sơn, Quảng Ngãi',
                            passportNumber: capt.citizenId || '',
                            isTemporary: false,
                          };
                          if (captainIdx >= 0) {
                            return prev.map((item, idx) =>
                              idx === captainIdx ? { ...item, ...updatedCaptainRow } : item
                            );
                          }
                          return [updatedCaptainRow, ...prev];
                        });
                      }}
                    />
                  </div>
                );
              })()}
            </div>

            {selectedCaptainActiveConflicts.length > 0 && (
              <div className="p-3 rounded-xl bg-red-50 border border-red-300 text-red-900 flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <div className="space-y-0.5 text-xs">
                  <p className="font-extrabold">
                    Trùng lịch đăng ký xuất bến của Thuyền trưởng {activeCaptainRow?.fullName} (Chặn nộp theo quy tắc R4)
                  </p>
                  <p className="text-[11px] leading-relaxed text-red-800">
                    {selectedCaptainActiveConflicts
                      .map(
                        (cf) =>
                          `Trùng khung thời gian với tàu ${cf.vesselName} (Hồ sơ ${cf.tripNumber} · xuất bến ${cf.otherDepartureLabel}, khoảng hành trình ${cf.otherWindowLabel})`
                      )
                      .join('; ')}
                    . Vui lòng chọn Thuyền trưởng khác hoặc điều chỉnh ngày/giờ xuất bến ở Bước 1 ngoài khung giờ bị trùng.
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Thanh tóm tắt tình trạng chứng chỉ thuyền viên */}
          <div
            className={`${
              isCaptain ? 'px-2.5 py-1.5' : 'px-3.5 py-2.5'
            } rounded-xl border flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-1.5 text-xs tabular-nums ${
              isCaptain && missingServerDocsInfo.hasStep2Missing
                ? 'bg-red-50/70 border-red-200'
                : 'bg-slate-50 border-slate-200'
            }`}
          >
            <div className="flex items-start sm:items-center gap-1.5 text-slate-700 min-w-0">
              <FileCheck
                className={`w-4 h-4 shrink-0 mt-0.5 sm:mt-0 ${
                  isCaptain && missingServerDocsInfo.hasStep2Missing ? 'text-red-600' : 'text-blue-600'
                }`}
              />
              <span className="leading-snug">
                Đội ngũ: <strong className="text-slate-900">{crewMembers.length} người</strong>
                <span className="mx-1.5 text-slate-400" aria-hidden="true">·</span>
                Chứng chỉ hợp lệ: <strong className="text-emerald-700">{readyCrewCertCount}/{crewMembers.length}</strong>
                {missingCrewCertCount > 0 && (
                  <>
                    <span className="mx-1.5 text-slate-400" aria-hidden="true">·</span>
                    <strong className="text-amber-700">Thiếu: {missingCrewCertCount}</strong>
                  </>
                )}
                {isCaptain && missingServerDocsInfo.hasStep2Missing && (
                  <>
                    <span className="mx-1.5 text-slate-400" aria-hidden="true">·</span>
                    <strong className="text-red-700">
                      Mất tệp máy chủ: {missingServerDocsInfo.crewMissingItems.length}
                    </strong>
                  </>
                )}
              </span>
            </div>
            {!isCaptain && (
              <span className="text-[11px] text-slate-500">
                Hỗ trợ tải ảnh (JPG, PNG, WEBP) hoặc PDF giấy chứng nhận
              </span>
            )}
          </div>

          {/* DANH SÁCH THUYỀN VIÊN TRỰC CA */}
          {isCaptain ? (
            /* Giao diện khối viền bo gọn gàng có header riêng cho từng mục 1, 2, 3, ... dành cho Chủ tàu */
            <div className="flex flex-col gap-1.5 text-xs">
              {crewMembers.map((cm, idx) => {
                const certCheck = crewCertChecks[idx];
                const linkedCertDoc = resolveCrewCertDoc(cm, certCheck);
                const isUploadingThisCrew = uploadingCrewCertId === cm.crewId;
                const isCaptainRow = (cm.positionTitle || '').toLowerCase().includes('thuyền trưởng');
                const isMissingName = !cm.fullName || cm.fullName.trim() === '';
                const isCertExpired = Boolean(cm.certExpireDate && cm.certExpireDate < todayIso);
                const isCertMissingOnServer = Boolean(
                  isDocMissingOnServer(linkedCertDoc) ||
                    (linkedCertDoc?.serverUrl && confirmedMissingUrls.includes(linkedCertDoc.serverUrl))
                );
                const needsUpload = !certCheck || certCheck.requiresStep5Upload || isCertMissingOnServer;
                const rowConflicts = RulesEngine.findCaptainActiveConflicts(
                  { crewId: cm.crewId, fullName: cm.fullName, certNumber: cm.certNumber },
                  existingTrip?.id,
                  selectedVesselId,
                  existingTrips,
                  currentTripSchedule,
                  routes
                );
                const hasRowConflict = rowConflicts.length > 0;
                const hasError =
                  isMissingName || isCertExpired || hasRowConflict || isCertMissingOnServer;

                return (
                  <div
                    key={idx}
                    className={`rounded-xl border overflow-hidden bg-white shadow-[0_2px_6px_-4px_rgba(10,60,130,0.08)] transition-colors ${
                      hasError
                        ? 'border-red-300'
                        : needsUpload
                        ? 'border-amber-300'
                        : 'border-[#cfe0f5]'
                    }`}
                  >
                    {/* Header riêng gọn cho từng mục 1, 2, 3, ... */}
                    <div
                      className={`px-2.5 py-1.5 border-b flex flex-wrap items-center justify-between gap-1.5 ${
                        hasError
                          ? 'bg-red-50/90 border-red-200'
                          : needsUpload
                          ? 'bg-amber-50/90 border-amber-200'
                          : 'bg-[#edf4fe] border-[#cfe0f5]'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 min-w-0 flex-1">
                        <span
                          className={`inline-flex items-center justify-center w-5 h-5 rounded-full text-[10px] font-black tabular-nums shrink-0 ${
                            hasError
                              ? 'bg-red-600 text-white'
                              : needsUpload
                              ? 'bg-amber-600 text-white'
                              : 'bg-[#072b61] text-white'
                          }`}
                        >
                          {idx + 1}
                        </span>
                        <span className="font-extrabold text-slate-900 text-xs leading-snug break-words">
                          {cm.positionTitle || `Thuyền viên #${idx + 1}`}
                          {cm.fullName?.trim() ? ` — ${cm.fullName.trim()}` : ''}
                        </span>
                        {cm.isTemporary && (
                          <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200 text-[10px] font-bold whitespace-nowrap shrink-0">
                            Mới
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {isCertMissingOnServer ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300 whitespace-nowrap">
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            <span>Thiếu tệp máy chủ</span>
                          </span>
                        ) : !needsUpload ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200 whitespace-nowrap">
                            <CheckCircle2 className="w-3 h-3 shrink-0" />
                            <span>{certCheck?.canReuse ? 'Tự đọc lại' : 'Hợp lệ'}</span>
                          </span>
                        ) : certCheck?.isExpired || isCertExpired ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300 whitespace-nowrap">
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            <span>Hết hạn</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300 whitespace-nowrap">
                            <AlertCircle className="w-3 h-3 shrink-0" />
                            <span>Cần bổ sung</span>
                          </span>
                        )}

                        {idx >= 3 && (
                          <button
                            type="button"
                            onClick={() => setCrewMembers(crewMembers.filter((_, i) => i !== idx))}
                            className="p-1 rounded-lg text-slate-500 hover:text-red-600 hover:bg-red-100/70 cursor-pointer transition shrink-0"
                            title="Xóa thuyền viên này"
                            aria-label="Xóa thuyền viên này"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Nội dung khai báo bên trong khối */}
                    <div className="p-2.5 flex flex-col lg:flex-row lg:items-start gap-2 bg-white">
                      {/* Chức danh */}
                      <div className="w-full lg:w-32 xl:w-36 shrink-0 flex flex-col gap-0.5">
                        <label className="text-[10.5px] font-bold text-slate-600">Chức danh (*)</label>
                        <input
                          type="text"
                          value={cm.positionTitle}
                          onChange={(e) => {
                            const val = e.target.value;
                            setCrewMembers((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, positionTitle: val } : item))
                            );
                          }}
                          className="w-full px-2.5 py-1.5 text-xs font-bold border border-slate-300 bg-white rounded-lg"
                        />
                      </div>

                      {/* Họ tên & đồng bộ danh bạ */}
                      <div className="w-full lg:flex-[1.35] min-w-0 flex flex-col gap-1.5">
                        <label className="text-[11px] font-bold text-slate-600">
                          Họ và tên (*) / Chọn từ danh bạ
                        </label>
                        <input
                          type="text"
                          value={cm.fullName}
                          placeholder="Nhập đầy đủ họ và tên..."
                          onChange={(e) => {
                            const val = e.target.value;
                            setCrewMembers((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, fullName: val } : item))
                            );
                          }}
                          className={`w-full px-2.5 py-1.5 text-xs font-bold border rounded-lg ${
                            isMissingName || hasRowConflict
                              ? 'border-red-500 bg-white'
                              : 'border-slate-300 bg-white'
                          }`}
                        />
                        {isMissingName && (
                          <p className="text-[11px] text-red-600 font-bold">Chưa nhập họ tên thuyền viên</p>
                        )}
                        {hasRowConflict && (
                          <p className="text-[11px] text-red-700 font-bold leading-snug">
                            ⛔ Trùng lịch xuất bến/hành trình: tàu {rowConflicts[0].vesselName} (
                            {rowConflicts[0].tripNumber} · {rowConflicts[0].otherWindowLabel})
                          </p>
                        )}
                        {(() => {
                          const roleMeta = getCrewRoleFilterMeta(cm.positionTitle, idx);
                          const roleCatalog = crewCatalog.filter(roleMeta.matches);
                          const roleOptions = roleCatalog.map((c) => ({
                            value: c.id,
                            label: c.fullName,
                            sublabel: `Số GCN: ${c.certNumber} · Hạn: ${c.certExpireDate}`,
                            searchText: c.fullName,
                          }));

                          return (
                            <SearchableCrewSelect
                              value={roleCatalog.some((c) => c.id === cm.crewId) ? cm.crewId : ''}
                              options={roleOptions}
                              placeholder={`-- Chọn ${roleMeta.label} (${roleCatalog.length}) --`}
                              searchPlaceholder={roleMeta.searchPlaceholder}
                              emptyText={`Không tìm thấy ${roleMeta.label.toLowerCase()} phù hợp`}
                              title={`Chọn nhanh ${roleMeta.label.toLowerCase()} từ danh bạ`}
                              triggerClassName="px-2 py-1.5 lg:py-1 border border-slate-200 rounded-lg bg-slate-50 hover:bg-white text-[11px] text-slate-700 font-medium"
                              onChange={(pickedId) => {
                                const picked = roleCatalog.find((c) => c.id === pickedId);
                                if (!picked) return;
                                if (picked.position === 'CAPTAIN' || isCaptainRow) {
                                  setSelectedCaptainId(picked.id);
                                }
                                setCrewMembers((prev) =>
                                  prev.map((item, i) =>
                                    i === idx
                                      ? {
                                          ...item,
                                          crewId: picked.id,
                                          fullName: picked.fullName,
                                          positionTitle: picked.positionTitle,
                                          certNumber: picked.certNumber,
                                          certExpireDate: picked.certExpireDate,
                                          passportNumber: picked.citizenId,
                                          isTemporary: false,
                                        }
                                      : item
                                  )
                                );
                              }}
                            />
                          );
                        })()}
                      </div>

                      {/* Số GCN & Hạn bằng */}
                      <div className="w-full lg:w-44 shrink-0 flex flex-col gap-1.5">
                        <label className="text-[11px] font-bold text-slate-600">Số GCNKNCM &amp; Hạn bằng</label>
                        <input
                          type="text"
                          value={cm.certNumber}
                          placeholder="Số GCNKNCM"
                          onChange={(e) => {
                            const val = e.target.value;
                            setCrewMembers((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, certNumber: val } : item))
                            );
                          }}
                          className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 bg-white rounded-lg"
                        />
                        <input
                          type="date"
                          value={cm.certExpireDate}
                          onChange={(e) => {
                            const val = e.target.value;
                            setCrewMembers((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, certExpireDate: val } : item))
                            );
                          }}
                          className={`w-full px-2 py-1.5 lg:py-1 text-[11px] font-bold border rounded-lg tabular-nums ${
                            isCertExpired
                              ? 'border-red-300 text-red-700 bg-red-50'
                              : 'border-slate-200 text-slate-700 bg-white'
                          }`}
                        />
                      </div>

                      {/* Tệp Giấy chứng nhận & Kết quả AI */}
                      <div className="w-full lg:flex-1 min-w-0 flex flex-col gap-1">
                        <span className="text-[11px] font-bold text-slate-600">Giấy chứng nhận (Ảnh / PDF)</span>
                        {linkedCertDoc ? (
                          <p
                            className="text-[11px] text-slate-700 break-all lg:break-normal lg:truncate"
                            title={linkedCertDoc.fileName}
                          >
                            <span className="font-mono font-bold text-slate-800 mr-1">
                              [{linkedCertDoc.fileType === 'PDF' ? 'PDF' : 'ẢNH'}]
                            </span>
                            {linkedCertDoc.fileName}
                          </p>
                        ) : (
                          <p className="text-[11px] text-slate-500">Chưa có tệp ảnh/PDF đính kèm</p>
                        )}
                        {renderCrewAiResultBox(cm, linkedCertDoc)}
                      </div>

                      {/* Thao tác */}
                      <div className="w-full lg:w-auto shrink-0 pt-2.5 border-t border-slate-100 lg:border-t-0 lg:pt-5 flex flex-wrap items-center justify-end gap-1.5">
                        {linkedCertDoc && !isCertMissingOnServer && (
                          <button
                            type="button"
                            onClick={() => setPreviewDocModal(linkedCertDoc)}
                            className="flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 inline-flex items-center gap-1 cursor-pointer transition whitespace-nowrap"
                            title="Xem ảnh hoặc file PDF giấy chứng nhận"
                          >
                            <Eye className="w-3.5 h-3.5 shrink-0" />
                            <span>Xem</span>
                          </button>
                        )}

                        <button
                          type="button"
                          disabled={isUploadingThisCrew}
                          onClick={() => triggerCrewCertUpload(cm.crewId)}
                          className={`flex-1 lg:flex-initial justify-center px-3 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer transition disabled:opacity-60 whitespace-nowrap ${
                            isCertMissingOnServer
                              ? 'bg-red-600 hover:bg-red-700 text-white'
                              : needsUpload
                              ? 'bg-amber-600 hover:bg-amber-700 text-white'
                              : 'bg-white hover:bg-slate-100 text-slate-700 border border-slate-300'
                          }`}
                          title={
                            isCertMissingOnServer
                              ? FILE_NOT_FOUND_ON_SERVER_MESSAGE
                              : needsUpload
                              ? 'Tải lên ảnh chụp hoặc tệp PDF giấy chứng nhận (AI tự động đối chiếu tên & bóc tách)'
                              : 'Thay thế bằng tệp giấy chứng nhận mới hơn'
                          }
                        >
                          {isUploadingThisCrew ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                          ) : (
                            <Upload className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span>
                            {isUploadingThisCrew
                              ? 'Đang tải...'
                              : isCertMissingOnServer
                              ? 'Tải lại tệp'
                              : needsUpload
                              ? 'Bổ sung'
                              : 'Thay tệp'}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden text-xs">
              <div className="lg:overflow-x-auto">
                <div className="w-full lg:min-w-[860px] flex flex-col">
                  {/* Hàng tiêu đề lưới bảng (chỉ hiển thị trên màn hình lớn lg+) */}
                  <div className="hidden lg:flex items-center bg-[#d9e8fc] text-[#07244d] text-[11px] font-extrabold border-b border-[#bdd5f6]">
                    <div className="py-3 px-2.5 lg:w-10 xl:w-11 shrink-0 text-center">STT</div>
                    <div className="py-3 px-2.5 lg:w-32 xl:w-36 shrink-0">Chức danh (*)</div>
                    <div className="py-3 px-2.5 lg:flex-[1.35] min-w-0">Họ và tên (*) / Chọn từ danh bạ</div>
                    <div className="py-3 px-2.5 lg:w-40 xl:w-44 shrink-0">Số GCNKNCM &amp; Hạn bằng</div>
                    <div className="py-3 px-2.5 lg:flex-1 min-w-0">Giấy chứng nhận (Ảnh / PDF)</div>
                    <div className="py-3 px-2.5 lg:w-40 xl:w-44 shrink-0 text-right">Thao tác</div>
                  </div>

                  {/* Danh sách từng thuyền viên */}
                  <div className="flex flex-col divide-y divide-slate-200">
                    {crewMembers.map((cm, idx) => {
                      const certCheck = crewCertChecks[idx];
                      const linkedCertDoc = resolveCrewCertDoc(cm, certCheck);
                      const isUploadingThisCrew = uploadingCrewCertId === cm.crewId;
                      const isCaptainRow = (cm.positionTitle || '').toLowerCase().includes('thuyền trưởng');
                      const isMissingName = !cm.fullName || cm.fullName.trim() === '';
                      const isCertExpired = Boolean(cm.certExpireDate && cm.certExpireDate < todayIso);
                      const needsUpload = !certCheck || certCheck.requiresStep5Upload;
                      const rowConflicts = RulesEngine.findCaptainActiveConflicts(
                        { crewId: cm.crewId, fullName: cm.fullName, certNumber: cm.certNumber },
                        existingTrip?.id,
                        selectedVesselId,
                        existingTrips,
                        currentTripSchedule,
                        routes
                      );
                      const hasRowConflict = rowConflicts.length > 0;
                      const isEvenRow = idx % 2 === 1;

                      return (
                        <div
                          key={idx}
                          className={`flex flex-col lg:flex-row lg:items-start p-3.5 lg:p-0 gap-3 lg:gap-0 transition-colors ${
                            isMissingName || isCertExpired || hasRowConflict
                              ? isEvenRow
                                ? 'bg-red-100/65 hover:bg-red-100/90 border-l-4 border-l-red-500'
                                : 'bg-red-50/55 hover:bg-red-100/70 border-l-4 border-l-red-500'
                              : needsUpload
                              ? isEvenRow
                                ? 'bg-amber-100/65 hover:bg-amber-100/90 border-l-4 border-l-amber-400'
                                : 'bg-amber-50/55 hover:bg-amber-100/70 border-l-4 border-l-amber-400'
                              : isEvenRow
                              ? 'bg-[#eaf2fc] hover:bg-[#dceafb]'
                              : 'bg-white hover:bg-blue-50/70'
                          }`}
                        >
                          {/* Cột 1: STT (trên mobile hiển thị thanh tiêu đề từng người) */}
                          <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-200/80 lg:border-b-0 lg:pb-0 lg:py-3 lg:px-2.5 lg:w-10 xl:w-11 shrink-0 lg:justify-center">
                            <div className="flex items-center gap-2 lg:block">
                              <span className="inline-flex items-center justify-center w-6 h-6 lg:w-auto lg:h-auto rounded-full lg:rounded-none bg-[#d9e8fc] lg:bg-transparent text-[#07244d] lg:text-slate-500 font-extrabold lg:font-semibold text-[11px] lg:text-xs tabular-nums shrink-0">
                                {idx + 1}
                              </span>
                              <span className="lg:hidden font-extrabold text-slate-900 text-xs">
                                {cm.positionTitle || `Thuyền viên #${idx + 1}`}
                              </span>
                            </div>
                            {cm.isTemporary && (
                              <span className="lg:hidden px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200 text-[10px] font-bold">
                                Thuyền viên mới
                              </span>
                            )}
                          </div>

                          {/* Cột 2: Chức danh */}
                          <div className="w-full lg:w-32 xl:w-36 shrink-0 lg:py-2.5 lg:px-2.5 flex flex-col gap-1">
                            <label className="lg:hidden text-[11px] font-bold text-slate-700">
                              Chức danh (*)
                            </label>
                            <input
                              type="text"
                              value={cm.positionTitle}
                              onChange={(e) => {
                                const val = e.target.value;
                                setCrewMembers((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, positionTitle: val } : item))
                                );
                              }}
                              className="w-full px-2.5 py-1.5 text-xs font-bold border border-slate-300 bg-white rounded-lg"
                            />
                            {cm.isTemporary && (
                              <span className="hidden lg:block text-[10px] font-semibold text-amber-700 mt-0.5">
                                Thuyền viên mới
                              </span>
                            )}
                          </div>

                          {/* Cột 3: Họ tên & đồng bộ danh bạ */}
                          <div className="w-full lg:flex-[1.35] min-w-0 lg:py-2.5 lg:px-2.5 flex flex-col gap-1.5">
                            <label className="lg:hidden text-[11px] font-bold text-slate-700">
                              Họ và tên (*) / Chọn từ danh bạ
                            </label>
                            <input
                              type="text"
                              value={cm.fullName}
                              placeholder="Nhập đầy đủ họ và tên..."
                              onChange={(e) => {
                                const val = e.target.value;
                                setCrewMembers((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, fullName: val } : item))
                                );
                              }}
                              className={`w-full px-2.5 py-1.5 text-xs font-bold border rounded-lg ${
                                isMissingName || hasRowConflict
                                  ? 'border-red-500 bg-white'
                                  : 'border-slate-300 bg-white'
                              }`}
                            />
                            {isMissingName && (
                              <p className="text-[11px] text-red-600 font-bold">
                                Chưa nhập họ tên thuyền viên
                              </p>
                            )}
                            {hasRowConflict && (
                              <p className="text-[11px] text-red-700 font-bold leading-snug">
                                ⛔ Trùng lịch xuất bến/hành trình: tàu {rowConflicts[0].vesselName} ({rowConflicts[0].tripNumber} · {rowConflicts[0].otherWindowLabel})
                              </p>
                            )}
                            {(() => {
                              const roleMeta = getCrewRoleFilterMeta(cm.positionTitle, idx);
                              const roleCatalog = crewCatalog.filter(roleMeta.matches);
                              const roleOptions = roleCatalog.map((c) => ({
                                value: c.id,
                                label: c.fullName,
                                sublabel: `Số GCN: ${c.certNumber} · Hạn: ${c.certExpireDate}`,
                                searchText: c.fullName,
                              }));

                              return (
                                <SearchableCrewSelect
                                  value={roleCatalog.some((c) => c.id === cm.crewId) ? cm.crewId : ''}
                                  options={roleOptions}
                                  placeholder={`-- Chọn ${roleMeta.label} (${roleCatalog.length}) --`}
                                  searchPlaceholder={roleMeta.searchPlaceholder}
                                  emptyText={`Không tìm thấy ${roleMeta.label.toLowerCase()} phù hợp`}
                                  title={`Chọn nhanh ${roleMeta.label.toLowerCase()} từ danh bạ`}
                                  triggerClassName="px-2 py-1.5 lg:py-1 border border-slate-200 rounded-lg bg-slate-50 hover:bg-white text-[11px] text-slate-700 font-medium"
                                  onChange={(pickedId) => {
                                    const picked = roleCatalog.find((c) => c.id === pickedId);
                                    if (!picked) return;
                                    if (picked.position === 'CAPTAIN' || isCaptainRow) {
                                      setSelectedCaptainId(picked.id);
                                    }
                                    setCrewMembers((prev) =>
                                      prev.map((item, i) =>
                                        i === idx
                                          ? {
                                              ...item,
                                              crewId: picked.id,
                                              fullName: picked.fullName,
                                              positionTitle: picked.positionTitle,
                                              certNumber: picked.certNumber,
                                              certExpireDate: picked.certExpireDate,
                                              passportNumber: picked.citizenId,
                                              isTemporary: false,
                                            }
                                          : item
                                      )
                                    );
                                  }}
                                />
                              );
                            })()}
                          </div>

                          {/* Cột 4: Số GCN & Hạn bằng */}
                          <div className="w-full lg:w-40 xl:w-44 shrink-0 lg:py-2.5 lg:px-2.5 flex flex-col gap-1.5">
                            <label className="lg:hidden text-[11px] font-bold text-slate-700">
                              Số GCNKNCM &amp; Hạn bằng
                            </label>
                            <input
                              type="text"
                              value={cm.certNumber}
                              placeholder="Số GCNKNCM"
                              onChange={(e) => {
                                const val = e.target.value;
                                setCrewMembers((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, certNumber: val } : item))
                                );
                              }}
                              className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 bg-white rounded-lg"
                            />
                            <input
                              type="date"
                              value={cm.certExpireDate}
                              onChange={(e) => {
                                const val = e.target.value;
                                setCrewMembers((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, certExpireDate: val } : item))
                                );
                              }}
                              className={`w-full px-2 py-1.5 lg:py-1 text-[11px] font-bold border rounded-lg tabular-nums ${
                                isCertExpired
                                  ? 'border-red-300 text-red-700 bg-red-50'
                                  : 'border-slate-200 text-slate-700 bg-white'
                              }`}
                            />
                          </div>

                          {/* Cột 5: Trạng thái & tệp Giấy chứng nhận */}
                          <div className="w-full lg:flex-1 min-w-0 lg:py-2.5 lg:px-2.5 flex flex-col gap-1">
                            <span className="lg:hidden text-[11px] font-bold text-slate-700">
                              Giấy chứng nhận (Ảnh / PDF)
                            </span>
                            {!needsUpload ? (
                              <span className="inline-flex items-center gap-1.5 font-bold text-emerald-700">
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                                <span>
                                  {certCheck?.canReuse ? 'Đã có (Tự đọc lại)' : 'Đã tải tệp hợp lệ'}
                                </span>
                              </span>
                            ) : certCheck?.isExpired || isCertExpired ? (
                              <span className="inline-flex items-center gap-1.5 font-extrabold text-red-700">
                                <AlertTriangle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                                <span>Hết hạn — Cần tải mới</span>
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 font-extrabold text-amber-700">
                                <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                                <span>Chưa có — Cần bổ sung</span>
                              </span>
                            )}

                            {linkedCertDoc ? (
                              <p
                                className="text-[11px] text-slate-600 break-all lg:break-normal lg:truncate lg:max-w-[240px]"
                                title={linkedCertDoc.fileName}
                              >
                                <span className="font-mono font-bold text-slate-700 mr-1">
                                  [{linkedCertDoc.fileType === 'PDF' ? 'PDF' : 'ẢNH'}]
                                </span>
                                {linkedCertDoc.fileName}
                              </p>
                            ) : (
                              <p className="text-[11px] text-slate-500">
                                Chưa có tệp ảnh/PDF đính kèm
                              </p>
                            )}

                            {renderCrewAiResultBox(cm, linkedCertDoc)}
                          </div>

                          {/* Cột 6: Thao tác */}
                          <div className="w-full lg:w-40 xl:w-44 shrink-0 pt-2.5 border-t border-slate-200/70 lg:border-t-0 lg:pt-2.5 lg:py-2.5 lg:px-2.5 flex items-center lg:justify-end">
                            <div className="w-full lg:w-auto flex items-center justify-end gap-1.5 flex-wrap">
                              {linkedCertDoc && (
                                <button
                                  type="button"
                                  onClick={() => setPreviewDocModal(linkedCertDoc)}
                                  className="flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 inline-flex items-center gap-1 cursor-pointer transition whitespace-nowrap"
                                  title="Xem ảnh hoặc file PDF giấy chứng nhận"
                                >
                                  <Eye className="w-3.5 h-3.5 shrink-0" />
                                  <span>Xem</span>
                                </button>
                              )}

                              <button
                                type="button"
                                disabled={isUploadingThisCrew}
                                onClick={() => triggerCrewCertUpload(cm.crewId)}
                                className={`flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer transition disabled:opacity-60 whitespace-nowrap ${
                                  needsUpload
                                    ? 'bg-amber-600 hover:bg-amber-700 text-white'
                                    : 'bg-white hover:bg-slate-100 text-slate-700 border border-slate-300'
                                }`}
                                title={
                                  needsUpload
                                    ? 'Tải lên ảnh chụp hoặc tệp PDF giấy chứng nhận (AI tự động đối chiếu tên & bóc tách)'
                                    : 'Thay thế bằng tệp giấy chứng nhận mới hơn'
                                }
                              >
                                {isUploadingThisCrew ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                                ) : (
                                  <Upload className="w-3.5 h-3.5 shrink-0" />
                                )}
                                <span>
                                  {isUploadingThisCrew
                                    ? 'Đang tải...'
                                    : needsUpload
                                    ? 'Bổ sung'
                                    : 'Thay tệp'}
                                </span>
                              </button>

                              {idx >= 3 && (
                                <button
                                  type="button"
                                  onClick={() => setCrewMembers(crewMembers.filter((_, i) => i !== idx))}
                                  className="p-2 lg:p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 cursor-pointer transition shrink-0"
                                  title="Xóa thuyền viên này"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
        );
      })()}

      {/* BƯỚC 3: HÀNH KHÁCH (DANH SÁCH HÀNH KHÁCH) */}
      {currentStep === 3 && (
        <div className={isCaptain ? 'space-y-2.5' : 'space-y-6'}>
          <div className={`border-b ${isCaptain ? 'pb-2' : 'pb-3'} flex items-center justify-between flex-wrap gap-2`}>
            <div>
              <h2 className={`${isCaptain ? 'text-sm sm:text-base' : 'text-base'} font-extrabold text-slate-900 flex items-center gap-1.5`}>
                <UserCheck className={`${isCaptain ? 'w-4 h-4' : 'w-5 h-5'} text-blue-600`} />
                Bước 3: Danh sách hành khách vận tải
              </h2>
              {!isCaptain && (
                <p className="text-xs text-slate-500">
                  Sức chứa tàu: <strong>{selectedVessel?.maxPassengers} khách</strong> • Nhập từng người hoặc nhập từ Excel
                </p>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleInsertFrequentPassengers}
                className={`${
                  isCaptain ? 'px-2.5 py-1 text-[11px] rounded-lg' : 'px-3 py-1.5 text-xs rounded-xl'
                } font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 transition cursor-pointer`}
              >
                Chèn khách quen
              </button>

              <button
                type="button"
                onClick={openAddPassengerModal}
                className={`${
                  isCaptain ? 'px-2.5 py-1 text-[11px] rounded-lg' : 'px-3.5 py-2 text-xs rounded-xl'
                } font-bold text-white bg-blue-600 hover:bg-blue-700 flex items-center gap-1 shadow-xs cursor-pointer whitespace-nowrap shrink-0`}
              >
                <Plus className={isCaptain ? 'w-3.5 h-3.5' : 'w-4 h-4'} />
                <span>Thêm hành khách</span>
              </button>
            </div>
          </div>

          {/* Dải thống kê số khách */}
          <div
            className={`${
              isCaptain ? 'p-2.5 rounded-xl gap-2' : 'p-4 rounded-2xl gap-3'
            } bg-blue-50 border border-blue-200 flex flex-col sm:flex-row sm:items-center justify-between text-xs`}
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`${isCaptain ? 'text-sm sm:text-base' : 'text-lg'} font-black text-blue-950`}>
                  {passengers.length} hành khách
                </span>
                <span className="text-[11px] font-bold text-slate-600">
                  / Tối đa {selectedVessel?.maxPassengers} khách
                </span>
                {passengers.length > (selectedVessel?.maxPassengers || 10) && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-red-600 text-white animate-pulse">
                    QUÁ TẢI ({passengers.length - (selectedVessel?.maxPassengers || 10)} người)
                  </span>
                )}
              </div>
              <p className={`text-slate-700 ${isCaptain ? 'text-[11px] mt-0.5' : 'mt-1'}`}>
                Bằng chữ: <strong className="capitalize underline">{numberToVietnameseWords(passengers.length)}</strong>.
              </p>
            </div>

            <div className="w-full sm:w-auto flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="flex-1 sm:flex-initial text-center bg-white px-2 py-0.5 rounded-lg border border-blue-200 text-slate-800 font-semibold">
                Việt Nam: <strong>{passengers.filter((p) => !p.isForeigner).length}</strong>
              </span>
              <span className="flex-1 sm:flex-initial text-center bg-white px-2 py-0.5 rounded-lg border border-blue-200 text-purple-800 font-semibold">
                Nước ngoài: <strong>{passengers.filter((p) => p.isForeigner).length}</strong>
              </span>
            </div>
          </div>

          {/* Công cụ Excel theo mẫu DANH SÁCH KHÁCH HÀNG */}
          <div className={`${isCaptain ? 'p-2 space-y-1' : 'p-3 space-y-2'} bg-slate-50 rounded-xl border border-slate-200 text-xs`}>
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-1.5 flex-wrap">
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handleImportExcel}
                  accept=".xlsx, .xls, .csv"
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className={`${
                    isCaptain ? 'px-2.5 py-1 text-[11px] rounded-lg' : 'px-3 py-1.5 text-xs rounded-xl'
                  } font-bold bg-white hover:bg-slate-100 text-slate-800 border border-slate-300 flex items-center gap-1.5 cursor-pointer shadow-2xs`}
                >
                  <Upload className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Nhập Excel</span>
                </button>

                <button
                  type="button"
                  onClick={handleDownloadExcelTemplate}
                  className={`${
                    isCaptain ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1.5 text-xs'
                  } text-blue-700 hover:underline flex items-center gap-1 cursor-pointer font-semibold`}
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Tải mẫu Excel</span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => setShowFullIdInList(!showFullIdInList)}
                className={`${isCaptain ? 'text-[11px]' : 'text-xs'} text-slate-600 hover:text-slate-900 flex items-center gap-1 cursor-pointer`}
              >
                {showFullIdInList ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5 text-blue-600" />}
                <span>{showFullIdInList ? 'Che bớt CCCD' : 'Hiện CCCD'}</span>
              </button>
            </div>
            {!isCaptain && (
              <p className="text-[11px] text-slate-500">
                Cấu trúc cột mẫu <strong>DANH SÁCH KHÁCH HÀNG</strong>: <span className="font-mono text-slate-700">TT | HỌ VÀ TÊN | Năm sinh (dd/mm/yyyy hoặc yyyy) | Địa chỉ | Quốc Tịch | CCCD/Hộ chiếu</span> (để trống Quốc Tịch mặc định là Việt Nam).
              </p>
            )}
          </div>

          {/* Bảng hành khách */}
          <div className="overflow-x-auto border border-slate-200 rounded-xl">
            <table className={`w-full text-left ${isCaptain ? 'text-[11px]' : 'text-xs'}`}>
              <thead className="bg-[#d9e8fc] text-[#07244d] font-extrabold border-b border-[#bdd5f6] text-[10.5px]">
                <tr>
                  <th className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} text-center w-9`}>TT</th>
                  <th className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} whitespace-nowrap`}>HỌ VÀ TÊN</th>
                  <th className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} text-center whitespace-nowrap`}>Năm sinh</th>
                  <th className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} whitespace-nowrap`}>Địa chỉ</th>
                  <th className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} text-center whitespace-nowrap`}>Quốc Tịch</th>
                  <th className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} whitespace-nowrap`}>CCCD/HC</th>
                  <th className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} text-center w-9`}>Xóa</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {passengers.length === 0 ? (
                  <tr>
                    <td colSpan={7} className={`${isCaptain ? 'p-4' : 'p-6'} text-center text-slate-400 italic bg-white`}>
                      Chưa có hành khách nào trong danh sách. Bạn có thể bấm &quot;Thêm hành khách&quot; hoặc tải lên tệp Excel theo mẫu DANH SÁCH KHÁCH HÀNG.
                    </td>
                  </tr>
                ) : (
                  passengers.map((p, idx) => (
                    <tr
                      key={p.id}
                      className={`${idx % 2 === 0 ? 'bg-white hover:bg-blue-50/70' : 'bg-[#eaf2fc] hover:bg-[#dceafb]'} transition-colors`}
                    >
                      <td className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} text-center font-bold text-slate-500 tabular-nums`}>{idx + 1}</td>
                      <td className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} font-bold text-slate-900`}>
                        <div>
                          {p.fullName}
                          {p.isForeigner && (
                            <span className="ml-1.5 text-[10px] font-semibold text-purple-700">
                              · Ngoại quốc
                            </span>
                          )}
                        </div>
                        {(p.phone || p.notes) && (
                          <p className="text-[10.5px] font-normal text-slate-500 truncate max-w-[200px]">
                            {p.phone ? `SĐT: ${showFullIdInList ? p.phone : maskPhone(p.phone)}` : ''}
                            {p.phone && p.notes ? ' · ' : ''}
                            {p.notes || ''}
                          </p>
                        )}
                      </td>
                      <td className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} text-center text-slate-700 tabular-nums whitespace-nowrap`}>
                        {p.birthDate || (p.birthYear > 0 ? p.birthYear : '—')}
                      </td>
                      <td className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} text-slate-700 max-w-[160px] truncate`}>{p.address || '—'}</td>
                      <td className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} text-center text-slate-700 whitespace-nowrap`}>
                        {p.nationality || 'Việt Nam'}
                      </td>
                      <td className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} font-mono tabular-nums font-semibold text-slate-800 whitespace-nowrap`}>
                        {p.idNumber ? (showFullIdInList ? p.idNumber : maskIdNumber(p.idNumber)) : '—'}
                      </td>
                      <td className={`${isCaptain ? 'py-1.5 px-2' : 'p-2.5'} text-center`}>
                        <button
                          type="button"
                          onClick={() => handleRemovePassenger(p.id)}
                          aria-label={`Xóa hành khách ${p.fullName}`}
                          className="p-1 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* BƯỚC 4: HÀNG HÓA VÀ GHI CHÚ */}
      {currentStep === 4 && (
        <div className={isCaptain ? 'space-y-3' : 'space-y-6'}>
          <div className={`border-b ${isCaptain ? 'pb-2' : 'pb-3'}`}>
            <h2 className={`${isCaptain ? 'text-sm sm:text-base' : 'text-base'} font-extrabold text-slate-900 flex items-center gap-1.5`}>
              <Package className={`${isCaptain ? 'w-4 h-4' : 'w-5 h-5'} text-blue-600`} />
              Bước 4: Hàng hóa, Áo phao &amp; Ghi chú
            </h2>
            <p className={`${isCaptain ? 'text-[11px]' : 'text-xs'} text-slate-500`}>
              Trọng tải hàng cho phép của tàu {selectedVessel?.name}: <strong>{selectedVessel?.maxCargoTons} tấn</strong>
            </p>
          </div>

          <div className={`grid grid-cols-1 ${isCaptain ? 'md:grid-cols-3 gap-2.5' : 'sm:grid-cols-2 gap-4'} text-xs`}>
            <div className={`${isCaptain ? 'p-3 rounded-xl space-y-2' : 'p-4 rounded-2xl space-y-3'} bg-slate-50 border border-slate-200`}>
              <label className={`block font-bold text-slate-800 ${isCaptain ? 'text-xs' : 'text-sm'}`}>
                Tổng khối lượng hàng hóa (tấn) (*):
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  step="0.05"
                  min={0}
                  max={20}
                  value={cargoTons}
                  onChange={(e) => setCargoTons(parseFloat(e.target.value) || 0)}
                  className={`w-full min-w-0 flex-1 ${
                    isCaptain ? 'px-2.5 py-1.5 text-base border' : 'p-3 text-2xl border-2'
                  } font-black text-slate-900 border-slate-300 rounded-xl bg-white tabular-nums`}
                />
                <button
                  type="button"
                  onClick={() => setCargoTons(0)}
                  className={`${
                    isCaptain ? 'px-2.5 py-2 text-[11px]' : 'px-3 py-2.5 sm:py-3 text-xs'
                  } bg-white border border-slate-300 hover:bg-slate-100 rounded-xl font-semibold cursor-pointer shrink-0 whitespace-nowrap`}
                >
                  0 tấn
                </button>
              </div>

              {cargoTons > (selectedVessel?.maxCargoTons || 4.25) ? (
                <p className="text-[11px] font-bold text-red-600 flex items-center gap-1">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  Vượt tải trọng! Tối đa {selectedVessel?.maxCargoTons} tấn.
                </p>
              ) : (
                <p className="text-[11px] text-emerald-700 font-semibold">
                  ✓ Trong giới hạn an toàn ({cargoTons}/{selectedVessel?.maxCargoTons} tấn).
                </p>
              )}
            </div>

            <div className={`${isCaptain ? 'p-3 rounded-xl space-y-2' : 'p-4 rounded-2xl space-y-3'} bg-slate-50 border border-slate-200`}>
              <label className={`block font-bold text-slate-800 ${isCaptain ? 'text-xs' : 'text-sm'}`}>
                Mô tả loại hàng hóa xếp trên tàu:
              </label>
              <textarea
                rows={isCaptain ? 2 : 3}
                value={cargoDescription}
                onChange={(e) => setCargoDescription(e.target.value)}
                placeholder="VD: Nhu yếu phẩm tươi sống, rau củ quả, bình nước khoáng..."
                className="w-full p-2 text-xs border border-slate-300 rounded-xl bg-white"
              />
            </div>

            {/* Áo phao cứu sinh — đưa lên cùng hàng ở màn hình tablet/desktop cho Chủ tàu */}
            <div
              className={`${
                isCaptain ? 'p-3 rounded-xl space-y-1.5' : 'sm:col-span-2 p-4 rounded-2xl space-y-2'
              } bg-emerald-50 border border-emerald-300 text-xs`}
            >
              <div className="flex flex-wrap items-center justify-between gap-1">
                <label className={`font-bold text-emerald-950 flex items-center gap-1.5 ${isCaptain ? 'text-xs' : 'text-sm'}`}>
                  <LifeBuoy className="w-4 h-4 text-emerald-700 shrink-0" />
                  Số áo phao có sẵn trên tàu (*):
                </label>
                {!isCaptain && (
                  <span className="text-emerald-800 font-bold">
                    Cần tối thiểu: {passengers.length + crewMembers.length} cái (100% người có áo phao)
                  </span>
                )}
              </div>
              <input
                type="number"
                min={0}
                value={actualLifeJackets}
                onChange={(e) => {
                  lifeJacketsManuallyEditedRef.current = true;
                  setActualLifeJackets(Math.max(0, parseInt(e.target.value) || 0));
                }}
                className={`${
                  isCaptain ? 'w-full px-2.5 py-1.5 text-base' : 'w-full sm:w-48 p-2.5 text-lg'
                } font-black border border-emerald-400 rounded-xl bg-white tabular-nums`}
              />
              <p className="text-[10.5px] text-emerald-900 font-semibold leading-snug tabular-nums">
                {isCaptain ? (
                  <>
                    Mặc định: {Number(selectedVessel?.maxPassengers) || 0} sức chở + 3 thuyền viên ={' '}
                    <strong>{(Number(selectedVessel?.maxPassengers) || 0) + 3} cái</strong>
                    {` • Tối thiểu chuyến này: ${passengers.length + crewMembers.length} cái`}
                  </>
                ) : (
                  <>
                    Mặc định: {Number(selectedVessel?.maxPassengers) || 0} sức chở + {crewMembers.length || selectedVessel?.minCrew || 0} thuyền viên ={' '}
                    <strong>{(Number(selectedVessel?.maxPassengers) || 0) + (crewMembers.length || selectedVessel?.minCrew || 0)} cái</strong>
                  </>
                )}
              </p>
            </div>
          </div>

          {/* Hàng quá cảnh */}
          <div className="pt-1.5 border-t">
            {!hasTransitCargo ? (
              <button
                type="button"
                onClick={() => setHasTransitCargo(true)}
                className="text-xs font-bold text-blue-600 hover:underline flex items-center gap-1 cursor-pointer"
              >
                + Có hàng quá cảnh (Mở rộng mục 13)
              </button>
            ) : (
              <div className={`${isCaptain ? 'p-2.5 rounded-xl' : 'p-4 rounded-2xl'} bg-amber-50 border border-amber-300 space-y-1.5`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-amber-900 uppercase">
                    Thông tin hàng quá cảnh:
                  </span>
                  <button
                    type="button"
                    onClick={() => setHasTransitCargo(false)}
                    className="text-xs text-red-600 hover:underline cursor-pointer font-semibold"
                  >
                    Đóng lại
                  </button>
                </div>
                <input
                  type="text"
                  value={transitCargoDescription}
                  onChange={(e) => setTransitCargoDescription(e.target.value)}
                  placeholder="Loại hàng, số lượng quá cảnh xếp dỡ tại cảng..."
                  className="w-full p-2 text-xs border border-amber-300 rounded-lg bg-white"
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* BƯỚC 5: HỒ SƠ VÀ GIẤY TỜ CHỨNG THỰC ĐÍNH KÈM (DẠNG DANH SÁCH) */}
      {/* ======================================================== */}
      {currentStep === 5 && (() => {
        const regDoc = activeUploadedDocuments.find((d) => d.category === 'REGISTRATION_CERT');
        const safetyDoc = activeUploadedDocuments.find((d) => d.category === 'TECH_SAFETY_CERT');
        const insuranceDoc = activeUploadedDocuments.find((d) => d.category === 'CIVIL_INSURANCE');
        const feeDocs = activeUploadedDocuments.filter(
          (d) => d.category === 'FEE_RECEIPT' && hasRealUploadedFile(d)
        );
        const otherDocs = activeUploadedDocuments.filter((d) => d.category === 'OTHER');

        const regServerMissing = isDocMissingOnServer(regDoc);
        const regServerFailed = !regServerMissing && isDocServerUploadFailed(regDoc);
        const safetyServerMissing = isDocMissingOnServer(safetyDoc);
        const safetyServerFailed = !safetyServerMissing && isDocServerUploadFailed(safetyDoc);
        const insuranceServerMissing = isDocMissingOnServer(insuranceDoc);
        const insuranceServerFailed = !insuranceServerMissing && isDocServerUploadFailed(insuranceDoc);
        const feeHasServerIssue = feeDocs.some((d) => isDocMissingOnServer(d) || isDocServerUploadFailed(d));
        const otherServerIssueCount = otherDocs.filter(
          (d) => isDocMissingOnServer(d) || isDocServerUploadFailed(d)
        ).length;

        const isSafetyExpired = Boolean(
          selectedVessel?.registryExpireDate && selectedVessel.registryExpireDate < todayIso
        );
        const isInsuranceExpired = Boolean(
          selectedVessel?.civilInsuranceExpireDate && selectedVessel.civilInsuranceExpireDate < todayIso
        );
        const hasValidFee = !feeHasServerIssue && feeDocs.length > 0;

        // Tổng số mục bắt buộc & số mục thiếu/hết hạn/mất tệp trên máy chủ cần cảnh báo
        const vesselRequiredMissing =
          (!regDoc || regServerMissing || regServerFailed ? 1 : 0) +
          (!safetyDoc || isSafetyExpired || safetyServerMissing || safetyServerFailed ? 1 : 0) +
          ((!insuranceDoc && isInsuranceExpired) || insuranceServerMissing || insuranceServerFailed ? 1 : 0);
        const feeMissing = hasValidFee ? 0 : 1;
        const totalRequiredItems = 3 + crewCertChecks.length + 1 + otherServerIssueCount;
        const totalMissingCount =
          vesselRequiredMissing +
          (!insuranceDoc && !isInsuranceExpired ? 1 : 0) +
          missingOrExpiredCrewCerts.length +
          feeMissing +
          otherServerIssueCount;
        const totalReadyCount = Math.max(0, totalRequiredItems - totalMissingCount);

        const renderStep5Item = ({
          itemKey,
          stt,
          title,
          subtitle,
          tone,
          isEvenRow,
          statusBadge,
          content,
          actions,
        }: {
          itemKey: string;
          stt: number;
          title: React.ReactNode;
          subtitle?: React.ReactNode;
          tone: 'error' | 'warning' | 'ok';
          isEvenRow?: boolean;
          statusBadge: React.ReactNode;
          content: React.ReactNode;
          actions: React.ReactNode;
        }) => {
          if (isCaptain) {
            return (
              <div
                key={itemKey}
                className={`rounded-xl border overflow-hidden bg-white shadow-[0_2px_6px_-4px_rgba(10,60,130,0.08)] transition-colors ${
                  tone === 'error'
                    ? 'border-red-300'
                    : tone === 'warning'
                    ? 'border-amber-300'
                    : 'border-[#cfe0f5]'
                }`}
              >
                {/* Header riêng gọn của từng mục 1, 2, 3, ... */}
                <div
                  className={`px-2.5 py-1.5 border-b flex flex-wrap items-center justify-between gap-1.5 ${
                    tone === 'error'
                      ? 'bg-red-50/90 border-red-200'
                      : tone === 'warning'
                      ? 'bg-amber-50/90 border-amber-200'
                      : 'bg-[#edf4fe] border-[#cfe0f5]'
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    <span
                      className={`inline-flex items-center justify-center w-5 h-5 rounded-full text-[10px] font-black tabular-nums shrink-0 ${
                        tone === 'error'
                          ? 'bg-red-600 text-white'
                          : tone === 'warning'
                          ? 'bg-amber-600 text-white'
                          : 'bg-[#072b61] text-white'
                      }`}
                    >
                      {stt}
                    </span>
                    <span className="font-extrabold text-slate-900 text-xs leading-snug break-words">
                      {title}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">{statusBadge}</div>
                </div>

                {/* Nội dung tệp đính kèm & thao tác bên trong khối */}
                <div className="p-2.5 bg-white flex flex-col lg:flex-row lg:items-center justify-between gap-2">
                  <div className="flex-1 min-w-0 flex flex-col gap-1">
                    {subtitle}
                    {content}
                  </div>
                  <div className="w-full lg:w-auto shrink-0 pt-2 border-t border-slate-100 lg:border-t-0 lg:pt-0 flex flex-wrap items-center justify-end gap-1.5">
                    {actions}
                  </div>
                </div>
              </div>
            );
          }

          const rowBgClass =
            tone === 'error'
              ? isEvenRow
                ? 'bg-red-100/65 hover:bg-red-100/90 border-l-4 border-l-red-500'
                : 'bg-red-50/70 hover:bg-red-100/75 border-l-4 border-l-red-500'
              : tone === 'warning'
              ? isEvenRow
                ? 'bg-amber-100/65 hover:bg-amber-100/90 border-l-4 border-l-amber-400'
                : 'bg-amber-50/55 hover:bg-amber-100/70 border-l-4 border-l-amber-400'
              : isEvenRow
              ? 'bg-[#eaf2fc] hover:bg-[#dceafb]'
              : 'bg-white hover:bg-blue-50/70';

          return (
            <div
              key={itemKey}
              className={`flex flex-col lg:flex-row lg:items-start p-3.5 lg:p-0 gap-2.5 lg:gap-0 transition-colors ${rowBgClass}`}
            >
              <div className="hidden lg:flex lg:w-10 xl:w-11 shrink-0 py-3 px-3 items-start justify-center font-bold text-slate-500 tabular-nums">
                {stt}
              </div>
              <div className="w-full lg:flex-[1.2] min-w-0 lg:py-3 lg:px-3 flex flex-col gap-1">
                <p className="font-bold text-slate-900 flex items-start gap-2 lg:block">
                  <span className="lg:hidden inline-flex items-center justify-center w-5 h-5 rounded-full bg-[#d9e8fc] text-[#07244d] text-[10px] font-extrabold shrink-0 mt-0.5 tabular-nums">
                    {stt}
                  </span>
                  <span>{title}</span>
                </p>
                {subtitle}
              </div>
              <div className="w-full lg:w-40 xl:w-44 shrink-0 lg:py-3 lg:px-3 flex items-center justify-between lg:block gap-2">
                <span className="lg:hidden text-[11px] font-semibold text-slate-500">Tình trạng:</span>
                {statusBadge}
              </div>
              <div className="w-full lg:flex-[1.35] min-w-0 lg:py-3 lg:px-3 flex flex-col gap-1">
                {content}
              </div>
              <div className="w-full lg:w-48 xl:w-52 shrink-0 pt-2.5 border-t border-slate-200/70 lg:border-t-0 lg:pt-3 lg:py-3 lg:px-3 flex items-center lg:justify-end">
                <div className="w-full lg:w-auto flex items-center justify-end gap-1.5 flex-wrap">
                  {actions}
                </div>
              </div>
            </div>
          );
        };

        return (
        <div className={isCaptain ? 'space-y-2.5' : 'space-y-5'}>
          {/* Tiêu đề & nút đồng bộ */}
          <div className={`border-b ${isCaptain ? 'pb-2' : 'pb-3'} flex flex-col lg:flex-row lg:items-center justify-between gap-2`}>
            <div className="min-w-0">
              <h2 className={`${isCaptain ? 'text-sm sm:text-base' : 'text-base'} font-extrabold text-slate-900 flex items-center gap-1.5`}>
                <Paperclip className={`${isCaptain ? 'w-4 h-4' : 'w-5 h-5'} text-blue-600 shrink-0`} />
                <span>Bước 5: Hồ sơ và Giấy tờ chứng thực đính kèm</span>
              </h2>
              <p className={`${isCaptain ? 'text-[11px]' : 'text-xs'} text-slate-500 mt-0.5 leading-snug`}>
                Phương tiện: <strong className="text-slate-800">{selectedVessel?.name} ({selectedVessel?.regNumber})</strong> • Thuyền trưởng:{' '}
                <strong className="text-slate-800">{crewCatalog.find((c) => c.id === selectedCaptainId)?.fullName || selectedVessel?.captainName || '—'}</strong>
              </p>
            </div>

            <div className="w-full lg:w-auto flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleRunSequentialStep5AiCheck()}
                className={`flex-1 lg:flex-initial justify-center ${
                  isCaptain ? 'px-2.5 py-1.5 text-[11px] rounded-lg' : 'px-3.5 py-2 text-xs rounded-xl'
                } font-bold flex items-center gap-1.5 transition cursor-pointer shadow-2xs border ${
                  batchAiProgress?.running
                    ? 'text-rose-800 bg-rose-50 hover:bg-rose-100 border-rose-300'
                    : 'text-blue-800 bg-blue-50 hover:bg-blue-100 border-blue-300'
                }`}
                title="Kiểm tra AI lần lượt từng giấy tờ, có thời gian chờ và tự thử lại khi gặp lỗi 429"
              >
                {batchAiProgress?.running ? (
                  <Loader2 className="w-3.5 h-3.5 text-rose-600 animate-spin shrink-0" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                )}
                <span>
                  {batchAiProgress?.running
                    ? `Dừng AI (${batchAiProgress.current}/${batchAiProgress.total})`
                    : 'Kiểm tra AI lần lượt'}
                </span>
              </button>
              <button
                type="button"
                disabled={isSyncingReusedDocs}
                onClick={handleReloadDefaultShipDocs}
                className={`flex-1 lg:flex-initial justify-center ${
                  isCaptain ? 'px-2.5 py-1.5 text-[11px] rounded-lg' : 'px-3.5 py-2 text-xs rounded-xl'
                } font-bold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 flex items-center gap-1.5 transition cursor-pointer shadow-2xs disabled:opacity-60`}
                title="Tự động nạp và sao chép các giấy tờ tái sử dụng của tàu và thuyền viên sang thư mục hồ sơ hiện tại"
              >
                {isSyncingReusedDocs ? (
                  <Loader2 className="w-3.5 h-3.5 text-emerald-600 animate-spin shrink-0" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                )}
                <span>{isSyncingReusedDocs ? 'Đang sao chép...' : isCaptain ? 'Đồng bộ giấy tờ tàu' : 'Đồng bộ giấy tờ dùng lại của tàu'}</span>
              </button>
            </div>
          </div>

          {batchAiProgress?.running && (
            <div className="p-2.5 rounded-xl bg-blue-50 border border-blue-200 text-xs text-blue-950 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-start sm:items-center gap-2 min-w-0">
                <Loader2 className="w-4 h-4 text-blue-600 animate-spin shrink-0 mt-0.5 sm:mt-0" />
                <div className="min-w-0">
                  <p className="font-bold break-words">
                    Đang kiểm tra AI lần lượt ({batchAiProgress.current}/{batchAiProgress.total}): {batchAiProgress.label}
                  </p>
                  {batchAiProgress.retryNotice ? (
                    <p className="text-[11px] text-amber-800 font-semibold mt-0.5">
                      {batchAiProgress.retryNotice}
                    </p>
                  ) : (
                    <p className="text-[11px] text-blue-700 mt-0.5">
                      Hệ thống xử lý từng giấy tờ kèm khoảng chờ để tránh giới hạn tốc độ 429.
                    </p>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  batchAiCancelRef.current = true;
                }}
                className="w-full sm:w-auto justify-center px-3 py-1 rounded-lg bg-white hover:bg-rose-50 text-rose-700 border border-rose-300 font-bold text-[11px] cursor-pointer shrink-0 inline-flex items-center"
              >
                Dừng lại
              </button>
            </div>
          )}

          {/* Thông báo lỗi trực tiếp tại Bước 5 cho tài khoản chủ tàu nếu có giấy tờ không còn trên máy chủ */}
          {isCaptain && missingServerDocsInfo.hasStep5Missing && (
            <div className="p-2.5 sm:p-3 rounded-xl bg-red-50 border border-red-300 text-red-950 space-y-2 text-xs">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1">
                  <p className="font-extrabold text-red-900">
                    Lỗi tệp giấy tờ ({missingServerDocsInfo.allMissingItems.length} tệp):{' '}
                    {FILE_NOT_FOUND_ON_SERVER_MESSAGE}
                  </p>
                  <p className="text-[11px] text-red-800 mt-0.5 leading-snug">
                    Các giấy tờ dưới đây không còn tệp lưu trên máy chủ nên không thể nộp hồ sơ. Vui lòng bấm <strong>Tải lại ngay</strong> để bổ sung bản ảnh hoặc PDF hợp lệ.
                  </p>
                </div>
              </div>
              <div className="flex flex-col gap-1.5 pl-0 sm:pl-6">
                {missingServerDocsInfo.allMissingItems.map((item) => {
                  const isUploadingItem =
                    item.type === 'CREW'
                      ? Boolean(item.crewId && uploadingCrewCertId === item.crewId)
                      : uploadingCategory === item.category;
                  return (
                    <div
                      key={item.key}
                      className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-white border border-red-200"
                    >
                      <div className="min-w-0 flex-1 text-[11px] leading-snug">
                        <span className="font-extrabold text-slate-900">{item.label}</span>
                        <span className="mx-1.5 text-slate-400">·</span>
                        <span className="font-mono text-red-700 break-all">{item.fileName}</span>
                      </div>
                      <button
                        type="button"
                        disabled={isUploadingItem}
                        onClick={() => {
                          if (item.type === 'CREW') {
                            if (item.crewId) {
                              triggerCrewCertUpload(item.crewId);
                            } else {
                              triggerCategoryDocUpload('CREW_CERTIFICATE');
                            }
                          } else {
                            triggerCategoryDocUpload(item.category);
                          }
                        }}
                        className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white font-extrabold text-[11px] inline-flex items-center gap-1 cursor-pointer transition disabled:opacity-60 whitespace-nowrap shrink-0"
                      >
                        {isUploadingItem ? (
                          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                        ) : (
                          <Upload className="w-3 h-3 shrink-0" />
                        )}
                        <span>{isUploadingItem ? 'Đang tải...' : 'Tải lại ngay'}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Thanh tổng hợp tình trạng hồ sơ giấy tờ */}
          <div
            className={`${
              isCaptain ? 'p-2.5 rounded-xl gap-2' : 'p-3.5 rounded-2xl gap-3'
            } border flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between text-xs ${
              isCaptain && missingServerDocsInfo.hasStep5Missing
                ? 'bg-red-50/90 border-red-300 text-red-950'
                : totalMissingCount > 0
                ? 'bg-amber-50/90 border-amber-300 text-amber-950'
                : 'bg-emerald-50/90 border-emerald-300 text-emerald-950'
            }`}
          >
            <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
              {isCaptain && missingServerDocsInfo.hasStep5Missing ? (
                <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5 sm:mt-0" />
              ) : totalMissingCount > 0 ? (
                <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5 sm:mt-0" />
              ) : (
                <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5 sm:mt-0" />
              )}
              <div className="min-w-0">
                <p className="font-extrabold">
                  {isCaptain && missingServerDocsInfo.hasStep5Missing
                    ? `Lỗi: Có ${missingServerDocsInfo.allMissingItems.length} tệp không còn trên máy chủ – vui lòng tải lại để bổ sung`
                    : totalMissingCount > 0
                    ? `Cảnh báo: Còn ${totalMissingCount} mục giấy tờ chưa đủ hoặc đã hết hạn cần bổ sung`
                    : 'Đầy đủ hồ sơ và giấy tờ chứng thực hợp lệ'}
                </p>
                <p className="text-[11px] opacity-85 mt-0.5 leading-relaxed">
                  Các giấy tờ dài hạn đã lưu trên hệ thống được tự động đọc lại. Bấm nút <strong>Bổ sung</strong> hoặc <strong>Tải lại</strong> tại từng dòng bị cảnh báo để tải ảnh hoặc file PDF tương ứng.
                </p>
              </div>
            </div>

            <div className="w-full sm:w-auto flex flex-wrap items-center gap-2 font-bold text-[11px] shrink-0">
              <span className="flex-1 sm:flex-initial text-center px-2.5 py-1 rounded-full bg-white border border-emerald-200 text-emerald-800">
                Đủ hợp lệ: {totalReadyCount}/{totalRequiredItems}
              </span>
              {totalMissingCount > 0 && (
                <span className="flex-1 sm:flex-initial text-center px-2.5 py-1 rounded-full bg-red-600 text-white">
                  Cần bổ sung: {totalMissingCount}
                </span>
              )}
            </div>
          </div>

          {/* Input ẩn cho thao tác chọn tệp và chụp ảnh từ camera */}
          <input
            type="file"
            ref={docFileInputRef}
            onChange={handleAddUploadedFile}
            accept=".pdf,.jpg,.jpeg,.png,.webp,image/*,application/pdf"
            className="hidden"
          />
          <input
            type="file"
            ref={cameraInputRef}
            onChange={handleAddUploadedFile}
            accept="image/*"
            capture="environment"
            className="hidden"
          />

          {/* ======================================================= */}
          {/* DANH SÁCH THỐNG NHẤT HỒ SƠ & GIẤY TỜ CHỨNG THỰC ĐÍNH KÈM (FLEXBOX LINH HOẠT) */}
          {/* ======================================================= */}
          <div
            className={
              isCaptain
                ? 'bg-white text-xs'
                : 'bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden text-xs'
            }
          >
            <div className={isCaptain ? '' : 'lg:overflow-x-auto'}>
              <div className={`w-full flex flex-col ${isCaptain ? 'gap-[5px]' : 'lg:min-w-[820px]'}`}>
                {/* Hàng tiêu đề lưới bảng (chỉ hiển thị cho các nhóm tài khoản không phải Chủ tàu trên lg+) */}
                {!isCaptain && (
                  <div className="hidden lg:flex items-center bg-[#d9e8fc] text-[#07244d] uppercase text-[10px] font-extrabold border-b border-[#bdd5f6]">
                    <div className="py-3 px-3 lg:w-10 xl:w-11 shrink-0 text-center">STT</div>
                    <div className="py-3 px-3 lg:flex-[1.2] min-w-0">Hồ sơ / Giấy tờ chứng thực</div>
                    <div className="py-3 px-3 lg:w-40 xl:w-44 shrink-0">Tình trạng</div>
                    <div className="py-3 px-3 lg:flex-[1.35] min-w-0">Tệp đính kèm / Hiệu lực</div>
                    <div className="py-3 px-3 lg:w-48 xl:w-52 shrink-0 text-right">Thao tác</div>
                  </div>
                )}

                <div className={`flex flex-col ${isCaptain ? 'gap-[5px]' : 'divide-y divide-slate-200'}`}>
                  {/* NHÓM I: GIẤY TỜ PHƯƠNG TIỆN VR-SB */}
                  <div
                    className={`bg-slate-100 py-2 px-3.5 lg:px-3 text-[11px] font-extrabold text-[#07244d] uppercase tracking-wide ${
                      isCaptain ? 'rounded-xl border border-slate-200' : ''
                    }`}
                  >
                    I. Giấy tờ phương tiện VR-SB ({selectedVessel?.name} — {selectedVessel?.regNumber})
                  </div>

                  {/* 1. GCN Đăng ký phương tiện */}
                  {renderStep5Item({
                    itemKey: 'doc-1-reg',
                    stt: 1,
                    title: 'Giấy chứng nhận đăng ký phương tiện thủy nội địa',
                    subtitle: (
                      <div>
                        <span className="inline-block text-[10px] font-semibold text-blue-700 bg-blue-50 px-1.5 py-0.5 rounded">
                          Bắt buộc • Tự động dùng lại
                        </span>
                      </div>
                    ),
                    tone:
                      regServerMissing || regServerFailed
                        ? 'error'
                        : !regDoc || !hasRealUploadedFile(regDoc)
                        ? 'warning'
                        : 'ok',
                    isEvenRow: false,
                    statusBadge: regDoc ? (
                      regServerMissing ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span>Thiếu tệp máy chủ</span>
                        </span>
                      ) : regServerFailed ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-rose-100 text-rose-800 border border-rose-300">
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span>Lưu máy chủ lỗi</span>
                        </span>
                      ) : hasRealUploadedFile(regDoc) ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200">
                          <CheckCircle2 className="w-3 h-3 shrink-0" />
                          <span>Đã có (Hợp lệ)</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300">
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span>Chưa có bản ảnh/PDF</span>
                        </span>
                      )
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Thiếu — Cần bổ sung</span>
                      </span>
                    ),
                    content: regDoc ? (
                      <div className="space-y-0.5">
                        <div className="flex items-start sm:items-center gap-1.5 min-w-0">
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-slate-100 text-slate-700 border border-slate-200 shrink-0">
                            {regDoc.fileType}
                          </span>
                          <span
                            className="font-semibold text-slate-900 break-all lg:break-normal lg:truncate lg:max-w-[320px]"
                            title={regDoc.fileName}
                          >
                            {regDoc.fileName}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500">
                          {hasRealUploadedFile(regDoc)
                            ? regDoc.validUntil || 'Hiệu lực lâu dài'
                            : 'Bản tham chiếu điện tử (chưa tải ảnh/PDF lên máy chủ — bấm Tải ảnh/PDF để lưu bản gốc)'}
                        </p>
                        {renderVesselDocAiResultBox(regDoc)}
                      </div>
                    ) : (
                      <p className="text-[11px] font-semibold text-red-700">
                        Chưa có bản scan/ảnh Giấy đăng ký phương tiện. Vui lòng bấm Bổ sung.
                      </p>
                    ),
                    actions: regDoc ? (
                      <>
                        <button
                          type="button"
                          onClick={() => setPreviewDocModal(regDoc)}
                          className="flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                        >
                          <Eye className="w-3.5 h-3.5 shrink-0" />
                          <span>Xem</span>
                        </button>
                        <button
                          type="button"
                          disabled={uploadingCategory === 'REGISTRATION_CERT'}
                          onClick={() => triggerCategoryDocUpload('REGISTRATION_CERT')}
                          className={`flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer disabled:opacity-60 whitespace-nowrap ${
                            hasRealUploadedFile(regDoc)
                              ? 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                              : 'bg-amber-600 hover:bg-amber-700 text-white shadow-2xs'
                          }`}
                        >
                          {uploadingCategory === 'REGISTRATION_CERT' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                          ) : (
                            <Upload className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span>{hasRealUploadedFile(regDoc) ? 'Thay tệp' : 'Tải ảnh/PDF'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRemoveUploadedDoc(regDoc.id)}
                          className="p-2 lg:p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 cursor-pointer shrink-0"
                          title="Xóa tệp"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={uploadingCategory === 'REGISTRATION_CERT'}
                        onClick={() => triggerCategoryDocUpload('REGISTRATION_CERT')}
                        className="w-full lg:w-auto justify-center px-3 py-2 lg:py-1.5 rounded-lg text-[11px] font-extrabold bg-amber-600 hover:bg-amber-700 text-white inline-flex items-center gap-1.5 shadow-2xs cursor-pointer disabled:opacity-60 whitespace-nowrap"
                      >
                        {uploadingCategory === 'REGISTRATION_CERT' ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                        ) : (
                          <Upload className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span>Bổ sung</span>
                      </button>
                    ),
                  })}

                  {/* 2. GCN An toàn kỹ thuật & BVMT (Đăng kiểm) */}
                  {renderStep5Item({
                    itemKey: 'doc-2-safety',
                    stt: 2,
                    title: 'Giấy CN an toàn kỹ thuật và BVMT (Đăng kiểm VR-SB)',
                    subtitle: (
                      <div>
                        <span className="inline-block text-[10px] font-semibold text-blue-700 bg-blue-50 px-1.5 py-0.5 rounded">
                          Bắt buộc • Hạn đăng kiểm:{' '}
                          {selectedVessel?.registryExpireDate ? formatDate(selectedVessel.registryExpireDate) : 'Chưa rõ'}
                        </span>
                      </div>
                    ),
                    tone:
                      !safetyDoc || isSafetyExpired || safetyServerMissing || safetyServerFailed
                        ? 'error'
                        : !hasRealUploadedFile(safetyDoc)
                        ? 'warning'
                        : 'ok',
                    isEvenRow: true,
                    statusBadge: !safetyDoc ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Thiếu — Cần bổ sung</span>
                      </span>
                    ) : safetyServerMissing ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Thiếu tệp máy chủ</span>
                      </span>
                    ) : safetyServerFailed ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-rose-100 text-rose-800 border border-rose-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Lưu máy chủ lỗi</span>
                      </span>
                    ) : isSafetyExpired ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Hết hạn đăng kiểm</span>
                      </span>
                    ) : hasRealUploadedFile(safetyDoc) ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200">
                        <CheckCircle2 className="w-3 h-3 shrink-0" />
                        <span>Đã có (Còn hạn)</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Chưa có bản ảnh/PDF</span>
                      </span>
                    ),
                    content: safetyDoc ? (
                      <div className="space-y-0.5">
                        <div className="flex items-start sm:items-center gap-1.5 min-w-0">
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-slate-100 text-slate-700 border border-slate-200 shrink-0">
                            {safetyDoc.fileType}
                          </span>
                          <span
                            className="font-semibold text-slate-900 break-all lg:break-normal lg:truncate lg:max-w-[320px]"
                            title={safetyDoc.fileName}
                          >
                            {safetyDoc.fileName}
                          </span>
                        </div>
                        <p className={`text-[11px] ${isSafetyExpired ? 'text-red-700 font-bold' : 'text-slate-500'}`}>
                          {isSafetyExpired
                            ? `Cảnh báo: Hết hạn đăng kiểm ngày ${formatDate(selectedVessel?.registryExpireDate)} — Cần bổ sung bản gia hạn mới.`
                            : hasRealUploadedFile(safetyDoc)
                            ? `Hiệu lực đến: ${safetyDoc.validUntil || formatDate(selectedVessel?.registryExpireDate)}`
                            : `Hiệu lực đến: ${safetyDoc.validUntil || formatDate(selectedVessel?.registryExpireDate)} • Chưa tải bản ảnh/PDF gốc lên máy chủ`}
                        </p>
                        {renderVesselDocAiResultBox(safetyDoc)}
                      </div>
                    ) : (
                      <p className="text-[11px] font-semibold text-red-700">
                        Chưa có Giấy CN an toàn KT &amp; BVMT. Vui lòng bấm Bổ sung.
                      </p>
                    ),
                    actions: (
                      <>
                        {safetyDoc && (
                          <button
                            type="button"
                            onClick={() => setPreviewDocModal(safetyDoc)}
                            className="flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                          >
                            <Eye className="w-3.5 h-3.5 shrink-0" />
                            <span>Xem</span>
                          </button>
                        )}
                        {!safetyDoc || isSafetyExpired ? (
                          <button
                            type="button"
                            disabled={uploadingCategory === 'TECH_SAFETY_CERT'}
                            onClick={() => triggerCategoryDocUpload('TECH_SAFETY_CERT')}
                            className="flex-1 lg:flex-initial justify-center px-3 py-2 lg:py-1.5 rounded-lg text-[11px] font-extrabold bg-amber-600 hover:bg-amber-700 text-white inline-flex items-center gap-1.5 shadow-2xs cursor-pointer disabled:opacity-60 whitespace-nowrap"
                          >
                            {uploadingCategory === 'TECH_SAFETY_CERT' ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                            ) : (
                              <Upload className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span>Bổ sung</span>
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled={uploadingCategory === 'TECH_SAFETY_CERT'}
                              onClick={() => triggerCategoryDocUpload('TECH_SAFETY_CERT')}
                              className={`flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer disabled:opacity-60 whitespace-nowrap ${
                                hasRealUploadedFile(safetyDoc)
                                  ? 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                                  : 'bg-amber-600 hover:bg-amber-700 text-white shadow-2xs'
                              }`}
                            >
                              {uploadingCategory === 'TECH_SAFETY_CERT' ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                              ) : (
                                <Upload className="w-3.5 h-3.5 shrink-0" />
                              )}
                              <span>{hasRealUploadedFile(safetyDoc) ? 'Thay tệp' : 'Tải ảnh/PDF'}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveUploadedDoc(safetyDoc.id)}
                              className="p-2 lg:p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 cursor-pointer shrink-0"
                              title="Xóa tệp"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                      </>
                    ),
                  })}

                  {/* 3. Bảo hiểm TNDS chủ tàu */}
                  {renderStep5Item({
                    itemKey: 'doc-3-insurance',
                    stt: 3,
                    title: 'Giấy chứng nhận bảo hiểm trách nhiệm dân sự chủ tàu',
                    subtitle: (
                      <div>
                        <span className="inline-block text-[10px] font-semibold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded">
                          Hạn BH TNDS trên sổ tàu:{' '}
                          {selectedVessel?.civilInsuranceExpireDate
                            ? formatDate(selectedVessel.civilInsuranceExpireDate)
                            : 'Chưa cập nhật'}
                        </span>
                      </div>
                    ),
                    tone:
                      insuranceServerMissing || insuranceServerFailed || isInsuranceExpired
                        ? 'error'
                        : !insuranceDoc
                        ? 'warning'
                        : 'ok',
                    isEvenRow: false,
                    statusBadge: insuranceServerMissing ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Thiếu tệp máy chủ</span>
                      </span>
                    ) : insuranceServerFailed ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-rose-100 text-rose-800 border border-rose-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Lưu máy chủ lỗi</span>
                      </span>
                    ) : isInsuranceExpired ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Hết hạn BH TNDS</span>
                      </span>
                    ) : insuranceDoc ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200">
                        <CheckCircle2 className="w-3 h-3 shrink-0" />
                        <span>Đã đính kèm</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Thiếu bản scan/ảnh</span>
                      </span>
                    ),
                    content: insuranceDoc ? (
                      <div className="space-y-0.5">
                        <div className="flex items-start sm:items-center gap-1.5 min-w-0">
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-slate-100 text-slate-700 border border-slate-200 shrink-0">
                            {insuranceDoc.fileType}
                          </span>
                          <span
                            className="font-semibold text-slate-900 break-all lg:break-normal lg:truncate lg:max-w-[320px]"
                            title={insuranceDoc.fileName}
                          >
                            {insuranceDoc.fileName}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500">
                          {insuranceDoc.fileSize} • {insuranceDoc.uploadedAt}
                          {insuranceDoc.validUntil ? ` • Hạn: ${insuranceDoc.validUntil}` : ''}
                        </p>
                        {renderVesselDocAiResultBox(insuranceDoc)}
                      </div>
                    ) : (
                      <p className={`text-[11px] font-semibold ${isInsuranceExpired ? 'text-red-700' : 'text-amber-800'}`}>
                        {isInsuranceExpired
                          ? 'Bảo hiểm TNDS đã hết hạn — Vui lòng bổ sung giấy chứng nhận bảo hiểm mới.'
                          : 'Chưa đính kèm ảnh/PDF Bảo hiểm TNDS. Bấm Bổ sung nếu có yêu cầu kiểm tra.'}
                      </p>
                    ),
                    actions: insuranceDoc ? (
                      <>
                        <button
                          type="button"
                          onClick={() => setPreviewDocModal(insuranceDoc)}
                          className="flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                        >
                          <Eye className="w-3.5 h-3.5 shrink-0" />
                          <span>Xem</span>
                        </button>
                        <button
                          type="button"
                          disabled={uploadingCategory === 'CIVIL_INSURANCE'}
                          onClick={() => triggerCategoryDocUpload('CIVIL_INSURANCE')}
                          className="flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 inline-flex items-center gap-1 cursor-pointer disabled:opacity-60 whitespace-nowrap"
                        >
                          {uploadingCategory === 'CIVIL_INSURANCE' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                          ) : (
                            <Upload className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span>Thay tệp</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRemoveUploadedDoc(insuranceDoc.id)}
                          className="p-2 lg:p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 cursor-pointer shrink-0"
                          title="Xóa tệp"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={uploadingCategory === 'CIVIL_INSURANCE'}
                        onClick={() => triggerCategoryDocUpload('CIVIL_INSURANCE')}
                        className="w-full lg:w-auto justify-center px-3 py-2 lg:py-1.5 rounded-lg text-[11px] font-extrabold bg-amber-600 hover:bg-amber-700 text-white inline-flex items-center gap-1.5 shadow-2xs cursor-pointer disabled:opacity-60 whitespace-nowrap"
                      >
                        {uploadingCategory === 'CIVIL_INSURANCE' ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                        ) : (
                          <Upload className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span>Bổ sung</span>
                      </button>
                    ),
                  })}

                  {/* NHÓM II: GIẤY CHỨNG NHẬN CHUYÊN MÔN THUYỀN VIÊN */}
                  <div
                    className={`bg-slate-100 py-2 px-3.5 lg:px-3 text-[11px] font-extrabold text-[#07244d] uppercase tracking-wide ${
                      isCaptain ? 'rounded-xl border border-slate-200' : ''
                    }`}
                  >
                    II. Giấy chứng nhận khả năng chuyên môn thuyền viên trực ca ({crewCertChecks.length} người)
                  </div>

                  {crewCertChecks.map((check, idx) => {
                    const crewIdx = crewMembers.findIndex(
                      (c) => c.crewId === check.crewId && c.certNumber === check.certNumber
                    );
                    const targetIdx = crewIdx >= 0 ? crewIdx : idx;
                    const memberRow = crewMembers[targetIdx];
                    const linkedDoc = memberRow
                      ? resolveCrewCertDoc(memberRow, check)
                      : check.currentStep5Doc;
                    const linkedMissingOnServer = isDocMissingOnServer(linkedDoc);
                    const linkedUploadFailed = !linkedMissingOnServer && isDocServerUploadFailed(linkedDoc);
                    const hasServerError = linkedMissingOnServer || linkedUploadFailed;
                    const isUploadingCrew = uploadingCrewCertId === check.crewId;
                    const rowStt = 4 + idx;
                    const isEvenRow = rowStt % 2 === 0;

                    return renderStep5Item({
                      itemKey: `${check.crewId}-${idx}`,
                      stt: rowStt,
                      title: (
                        <>
                          Chứng chỉ {check.positionTitle}:{' '}
                          <span className="text-blue-800">{check.fullName || '(Chưa nhập họ tên)'}</span>
                        </>
                      ),
                      subtitle: (
                        <p className="text-[11px] text-slate-600 font-mono">
                          Số bằng: {check.certNumber || '---'} • Hạn:{' '}
                          {check.effectiveExpireDate ? formatDate(check.effectiveExpireDate) : 'Chưa có'}
                        </p>
                      ),
                      tone:
                        hasServerError || (check.requiresStep5Upload && check.isExpired)
                          ? 'error'
                          : check.requiresStep5Upload
                          ? 'warning'
                          : 'ok',
                      isEvenRow,
                      statusBadge: linkedMissingOnServer ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span>Thiếu tệp máy chủ</span>
                        </span>
                      ) : linkedUploadFailed ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-rose-100 text-rose-800 border border-rose-300">
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span>Lưu máy chủ lỗi</span>
                        </span>
                      ) : check.status === 'REUSE_VALID' ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200">
                          <CheckCircle2 className="w-3 h-3 shrink-0" />
                          <span>Đã có — Tự đọc lại</span>
                        </span>
                      ) : check.status === 'UPLOADED_IN_STEP5' ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-blue-100 text-blue-800 border border-blue-200">
                          <CheckCircle2 className="w-3 h-3 shrink-0" />
                          <span>Đã bổ sung hợp lệ</span>
                        </span>
                      ) : check.status === 'EXPIRED_REQUIRE_UPLOAD' ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span>Hết hạn — Cần bổ sung</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300">
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span>Thiếu — Cần bổ sung</span>
                        </span>
                      ),
                      content:
                        linkedDoc && !check.requiresStep5Upload && !hasServerError ? (
                          <div className="space-y-0.5">
                            <div className="flex items-start sm:items-center gap-1.5 min-w-0">
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-extrabold border shrink-0 ${
                                  linkedDoc.fileType === 'PDF'
                                    ? 'bg-red-50 text-red-700 border-red-200'
                                    : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                }`}
                              >
                                {linkedDoc.fileType === 'PDF' ? 'PDF' : 'ẢNH'}
                              </span>
                              <span
                                className="font-semibold text-slate-900 break-all lg:break-normal lg:truncate lg:max-w-[320px]"
                                title={linkedDoc.fileName}
                              >
                                {linkedDoc.fileName}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-500">
                              {check.canReuse
                                ? 'Đọc lại từ hệ thống (không cần tải lại)'
                                : `Đã tải lên • ${linkedDoc.fileSize}`}
                            </p>
                            {renderCrewAiResultBox(
                              memberRow || { crewId: check.crewId, fullName: check.fullName },
                              linkedDoc
                            )}
                          </div>
                        ) : (
                          <div className="space-y-1.5">
                            {linkedDoc && hasServerError ? (
                              <div className="flex items-start sm:items-center gap-1.5 min-w-0">
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-extrabold border shrink-0 bg-red-50 text-red-700 border-red-200">
                                  {linkedDoc.fileType === 'PDF' ? 'PDF' : 'ẢNH'}
                                </span>
                                <span
                                  className="font-semibold text-red-900 break-all lg:break-normal lg:truncate lg:max-w-[320px]"
                                  title={linkedDoc.fileName}
                                >
                                  {linkedDoc.fileName}
                                </span>
                              </div>
                            ) : (
                              <p
                                className={`text-[11px] font-semibold ${
                                  check.isExpired ? 'text-red-700' : 'text-amber-900'
                                }`}
                              >
                                {check.isExpired
                                  ? 'Chứng chỉ đã hết hạn — Cập nhật ngày hết hạn mới & bổ sung ảnh/PDF.'
                                  : 'Chưa có ảnh/file chứng chỉ trên hệ thống — Vui lòng bấm Bổ sung.'}
                              </p>
                            )}
                            {check.isExpired && memberRow && (
                              <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2">
                                <input
                                  type="text"
                                  value={memberRow.certNumber || ''}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setCrewMembers((prev) =>
                                      prev.map((item, i) => (i === targetIdx ? { ...item, certNumber: val } : item))
                                    );
                                  }}
                                  placeholder="Số bằng mới"
                                  className="w-full sm:w-36 px-2 py-1.5 sm:py-1 text-[11px] font-mono border border-slate-300 rounded-lg bg-white"
                                />
                                <input
                                  type="date"
                                  value={memberRow.certExpireDate || ''}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setCrewMembers((prev) =>
                                      prev.map((item, i) =>
                                        i === targetIdx ? { ...item, certExpireDate: val } : item
                                      )
                                    );
                                  }}
                                  className={`w-full sm:w-auto px-2 py-1.5 sm:py-1 text-[11px] font-bold border rounded-lg bg-white ${
                                    (memberRow.certExpireDate || '') < todayIso
                                      ? 'border-red-400 text-red-700'
                                      : 'border-emerald-400 text-emerald-800'
                                  }`}
                                />
                              </div>
                            )}
                            {check.currentStep5Doc && !hasServerError && (
                              <p className="text-[10px] text-amber-800 font-semibold break-words">
                                Tệp vừa chọn: {check.currentStep5Doc.fileName} (cần hạn ≥ {formatDate(todayIso)})
                              </p>
                            )}
                            {renderCrewAiResultBox(
                              memberRow || { crewId: check.crewId, fullName: check.fullName },
                              linkedDoc
                            )}
                          </div>
                        ),
                      actions: (
                        <>
                          {linkedDoc && !linkedMissingOnServer && (
                            <button
                              type="button"
                              onClick={() => setPreviewDocModal(linkedDoc)}
                              className="flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                            >
                              <Eye className="w-3.5 h-3.5 shrink-0" />
                              <span>Xem</span>
                            </button>
                          )}
                          {check.requiresStep5Upload || hasServerError ? (
                            <button
                              type="button"
                              disabled={isUploadingCrew}
                              onClick={() => triggerCrewCertUpload(check.crewId)}
                              className={`flex-1 lg:flex-initial justify-center px-3 py-2 lg:py-1.5 rounded-lg text-[11px] font-extrabold text-white inline-flex items-center gap-1.5 shadow-2xs cursor-pointer disabled:opacity-60 whitespace-nowrap ${
                                hasServerError
                                  ? 'bg-red-600 hover:bg-red-700'
                                  : 'bg-amber-600 hover:bg-amber-700'
                              }`}
                            >
                              {isUploadingCrew ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                              ) : (
                                <Upload className="w-3.5 h-3.5 shrink-0" />
                              )}
                              <span>
                                {isUploadingCrew ? 'Đang tải...' : hasServerError ? 'Tải lại' : 'Bổ sung'}
                              </span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={isUploadingCrew}
                              onClick={() => triggerCrewCertUpload(check.crewId)}
                              className="flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 inline-flex items-center gap-1 cursor-pointer disabled:opacity-60 whitespace-nowrap"
                            >
                              {isUploadingCrew ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                              ) : (
                                <Upload className="w-3.5 h-3.5 shrink-0" />
                              )}
                              <span>Thay tệp</span>
                            </button>
                          )}
                        </>
                      ),
                    });
                  })}

                  {/* NHÓM III: CHỨNG TỪ NỘP PHÍ, LỆ PHÍ CẢNG BẾN (R11) */}
                  <div
                    className={`bg-slate-100 py-2 px-3.5 lg:px-3 text-[11px] font-extrabold text-[#07244d] uppercase tracking-wide ${
                      isCaptain ? 'rounded-xl border border-slate-200' : ''
                    }`}
                  >
                    III. Chứng từ nộp phí, lệ phí cảng bến chuyến này (Quy tắc R11)
                  </div>

                  {renderStep5Item({
                    itemKey: 'doc-fee-receipt',
                    stt: 4 + crewCertChecks.length,
                    title: 'Biên lai nộp phí, lệ phí cảng vụ / Chứng từ chuyển khoản',
                    subtitle: (
                      <div>
                        <span className="inline-block text-[10px] font-semibold text-blue-700 bg-blue-50 px-1.5 py-0.5 rounded">
                          Bắt buộc (R11) • Tải ảnh/PDF biên lai và nhập mã giao dịch (nếu có)
                        </span>
                      </div>
                    ),
                    tone: !hasValidFee ? 'error' : 'ok',
                    isEvenRow: (4 + crewCertChecks.length) % 2 === 0,
                    statusBadge: feeHasServerIssue ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Thiếu tệp máy chủ</span>
                      </span>
                    ) : hasValidFee ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200">
                        <CheckCircle2 className="w-3 h-3 shrink-0" />
                        <span>Đã có ({feeDocs.length} tệp)</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>Thiếu — Cần bổ sung</span>
                      </span>
                    ),
                    content:
                      feeDocs.length > 0 ? (
                        <div className="space-y-2">
                          {feeDocs.map((doc) => (
                            <div
                              key={doc.id}
                              className="bg-slate-50 px-2 py-1.5 rounded-lg border border-slate-200 space-y-1"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span className="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-white text-slate-700 border border-slate-200 shrink-0">
                                    {doc.fileType}
                                  </span>
                                  <span className="font-semibold text-slate-900 truncate" title={doc.fileName}>
                                    {doc.fileName}
                                  </span>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => setPreviewDocModal(doc)}
                                    className="text-blue-600 hover:underline font-bold text-[11px] px-1 cursor-pointer"
                                  >
                                    Xem
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveUploadedDoc(doc.id)}
                                    className="text-slate-400 hover:text-red-600 p-0.5 cursor-pointer"
                                    title="Xóa biên lai"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                </div>
                              </div>
                              {renderVesselDocAiResultBox(doc)}
                            </div>
                          ))}
                          <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 pt-0.5">
                            <label
                              htmlFor="step5-fee-tx-code"
                              className="text-[11px] font-bold text-slate-700 shrink-0"
                            >
                              Mã GD:
                            </label>
                            <input
                              id="step5-fee-tx-code"
                              type="text"
                              value={feeTransactionCode}
                              onChange={(e) => setFeeTransactionCode(e.target.value)}
                              placeholder="Nhập mã giao dịch trên biên lai..."
                              className="w-full sm:max-w-xs px-2.5 py-1.5 text-xs font-mono font-semibold text-slate-900 bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none"
                            />
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <p className="text-[11px] font-semibold text-red-700">
                            Chưa có ảnh/PDF biên lai nộp phí. Vui lòng bấm Bổ sung hoặc Chụp để tải biên lai.
                          </p>
                          <div className="flex flex-col sm:flex-row sm:items-center gap-1.5">
                            <label
                              htmlFor="step5-fee-tx-code-empty"
                              className="text-[11px] font-bold text-slate-400 shrink-0"
                            >
                              Mã GD:
                            </label>
                            <input
                              id="step5-fee-tx-code-empty"
                              type="text"
                              value=""
                              disabled
                              readOnly
                              placeholder="Để trống khi chưa có ảnh biên lai"
                              className="w-full sm:max-w-xs px-2.5 py-1.5 text-xs font-mono text-slate-400 bg-slate-100 border border-slate-200 rounded-lg cursor-not-allowed"
                            />
                          </div>
                        </div>
                      ),
                    actions: (
                      <>
                        <button
                          type="button"
                          disabled={uploadingCategory === 'FEE_RECEIPT'}
                          onClick={() => triggerCategoryDocUpload('FEE_RECEIPT', false)}
                          className={`flex-1 lg:flex-initial justify-center px-3 py-2 lg:py-1.5 rounded-lg text-[11px] font-extrabold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60 whitespace-nowrap ${
                            !hasValidFee
                              ? 'bg-amber-600 hover:bg-amber-700 text-white shadow-2xs'
                              : 'bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200'
                          }`}
                        >
                          {uploadingCategory === 'FEE_RECEIPT' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                          ) : (
                            <Upload className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span>{feeDocs.length > 0 ? 'Thêm biên lai' : 'Bổ sung'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={uploadingCategory === 'FEE_RECEIPT'}
                          onClick={() => triggerCategoryDocUpload('FEE_RECEIPT', true)}
                          className="flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 inline-flex items-center gap-1 cursor-pointer disabled:opacity-60 whitespace-nowrap"
                          title="Chụp ảnh biên lai bằng camera"
                        >
                          <Camera className="w-3.5 h-3.5 shrink-0" />
                          <span>Chụp</span>
                        </button>
                      </>
                    ),
                  })}

                  {/* NHÓM IV: GIẤY TỜ BỔ SUNG KHÁC (NẾU CÓ) */}
                  {otherDocs.length > 0 && (
                    <>
                      <div
                        className={`bg-slate-100 py-2 px-3.5 lg:px-3 text-[11px] font-extrabold text-[#07244d] uppercase tracking-wide ${
                          isCaptain ? 'rounded-xl border border-slate-200' : ''
                        }`}
                      >
                        IV. Giấy tờ, biên bản bổ sung khác ({otherDocs.length} tệp)
                      </div>
                      {otherDocs.map((doc, oIdx) => {
                        const otherStt = 5 + crewCertChecks.length + oIdx;
                        const otherMissing = isDocMissingOnServer(doc);
                        const otherFailed = !otherMissing && isDocServerUploadFailed(doc);
                        return renderStep5Item({
                          itemKey: doc.id,
                          stt: otherStt,
                          title: doc.categoryName,
                          subtitle: doc.note ? <p className="text-[11px] text-slate-500">{doc.note}</p> : undefined,
                          tone: otherMissing || otherFailed ? 'error' : 'ok',
                          isEvenRow: otherStt % 2 === 0,
                          statusBadge: otherMissing ? (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 border border-red-300">
                              <AlertTriangle className="w-3 h-3 shrink-0" />
                              <span>Thiếu tệp máy chủ</span>
                            </span>
                          ) : otherFailed ? (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-rose-100 text-rose-800 border border-rose-300">
                              <AlertTriangle className="w-3 h-3 shrink-0" />
                              <span>Lưu máy chủ lỗi</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-blue-100 text-blue-800 border border-blue-200">
                              <CheckCircle2 className="w-3 h-3 shrink-0" />
                              <span>Đã đính kèm</span>
                            </span>
                          ),
                          content: (
                            <div className="space-y-0.5">
                              <div className="flex items-start sm:items-center gap-1.5 min-w-0">
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-slate-100 text-slate-700 border border-slate-200 shrink-0">
                                  {doc.fileType}
                                </span>
                                <span
                                  className="font-semibold text-slate-900 break-all lg:break-normal lg:truncate lg:max-w-[320px]"
                                  title={doc.fileName}
                                >
                                  {doc.fileName}
                                </span>
                              </div>
                              <p className="text-[11px] text-slate-500">
                                {doc.fileSize} • {doc.uploadedAt}
                                {doc.validUntil ? ` • Hạn: ${doc.validUntil}` : ''}
                              </p>
                              {renderVesselDocAiResultBox(doc)}
                            </div>
                          ),
                          actions: (
                            <>
                              <button
                                type="button"
                                onClick={() => setPreviewDocModal(doc)}
                                className="flex-1 lg:flex-initial justify-center px-2.5 py-2 lg:py-1.5 rounded-lg text-[11px] font-bold bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                              >
                                <Eye className="w-3.5 h-3.5 shrink-0" />
                                <span>Xem</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleRemoveUploadedDoc(doc.id)}
                                className="p-2 lg:p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 cursor-pointer shrink-0"
                                title="Xóa tệp"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </>
                          ),
                        });
                      })}
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Thanh bổ sung giấy tờ khác ở cuối danh sách */}
            <div
              className={`px-3.5 sm:px-4 py-3 bg-slate-50 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 text-xs ${
                isCaptain ? 'mt-[5px] rounded-xl border border-slate-200' : 'border-t border-slate-200'
              }`}
            >
              <div className="w-full lg:flex-1 min-w-0">
                <input
                  type="text"
                  value={docNoteInput}
                  onChange={(e) => setDocNoteInput(e.target.value)}
                  placeholder="Ghi chú / số hiệu giấy tờ khác muốn đính kèm thêm (không bắt buộc)..."
                  className="w-full px-3 py-2 lg:py-1.5 text-xs border border-slate-300 rounded-xl bg-white"
                />
              </div>
              <div className="w-full lg:w-auto flex flex-col sm:flex-row items-stretch sm:items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={uploadingCategory === 'OTHER'}
                  onClick={() => triggerCategoryDocUpload('OTHER', false)}
                  className="w-full sm:flex-1 lg:flex-initial justify-center px-3 py-2 lg:py-1.5 bg-[#072b61] hover:bg-[#0c4a9c] text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-60 whitespace-nowrap"
                >
                  {uploadingCategory === 'OTHER' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  ) : (
                    <Plus className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>Bổ sung giấy tờ khác (PDF / Ảnh)</span>
                </button>
                <button
                  type="button"
                  disabled={uploadingCategory === 'OTHER'}
                  onClick={() => triggerCategoryDocUpload('OTHER', true)}
                  className="w-full sm:flex-1 lg:flex-initial justify-center px-3 py-2 lg:py-1.5 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-60 whitespace-nowrap"
                >
                  <Camera className="w-3.5 h-3.5 shrink-0" />
                  <span>Chụp camera</span>
                </button>
              </div>
            </div>
          </div>
        </div>
        );
      })()}

      {/* ======================================================== */}
      {/* BƯỚC 6: DANH SÁCH KẾT QUẢ KIỂM TRA TÀU, THUYỀN VIÊN, HÀNG HÓA & GIẤY TỜ */}
      {/* ======================================================== */}
      {currentStep === 6 && (() => {
        const { totalCount, passedCount, warningCount, blockingCount, items } = step6InspectionSummary;

        const filteredItems =
          step6RuleFilter === 'ALL'
            ? items
            : items.filter((item) => item.status === step6RuleFilter);

        const groupOrder: Array<{
          key: 'TAU' | 'THUYEN_VIEN' | 'HANG_HOA' | 'GIAY_TO_TAU';
          title: string;
        }> = [
          { key: 'TAU', title: 'I. Kiểm tra phương tiện (Tàu)' },
          { key: 'THUYEN_VIEN', title: 'II. Kiểm tra thuyền viên' },
          { key: 'HANG_HOA', title: 'III. Kiểm tra hàng hóa' },
          { key: 'GIAY_TO_TAU', title: 'IV. Kiểm tra giấy tờ liên quan đến thuyền' },
        ];

        let rowSerial = 0;

        return (
        <div className={isCaptain ? 'space-y-2.5' : 'space-y-5'}>
          {/* Tiêu đề & Công cụ hỗ trợ */}
          <div className={`border-b border-slate-200 ${isCaptain ? 'pb-2' : 'pb-3'} flex items-center justify-between flex-wrap gap-2`}>
            <div>
              <h2 className={`${isCaptain ? 'text-sm sm:text-base' : 'text-base'} font-extrabold text-slate-900 flex items-center gap-1.5`}>
                <ShieldCheck className={`${isCaptain ? 'w-4 h-4' : 'w-5 h-5'} text-blue-600 shrink-0`} />
                Bước 6: Danh sách kết quả kiểm tra &amp; Nộp hồ sơ
              </h2>
              {!isCaptain && (
                <p className="text-xs text-slate-500 mt-0.5">
                  Phương tiện: <strong className="text-slate-800">{selectedVessel?.name} ({selectedVessel?.regNumber})</strong> · Kiểm tra tàu, thuyền viên, hàng hóa và giấy tờ liên quan đến thuyền
                </p>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowAiChatDrawer(true)}
                className={`${
                  isCaptain ? 'px-2.5 py-1 text-[11px] rounded-lg' : 'px-3 py-1.5 text-xs rounded-xl'
                } font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0`}
              >
                <MessageSquare className="w-3.5 h-3.5 text-blue-600" />
                <span>Chat hướng dẫn</span>
              </button>
            </div>
          </div>

          {/* Thanh tổng hợp kết quả kiểm tra & Bộ lọc trạng thái */}
          <div
            className={`${
              isCaptain ? 'p-2.5 rounded-xl gap-2' : 'p-3.5 rounded-2xl gap-3'
            } border flex flex-wrap items-center justify-between text-xs ${
              blockingCount > 0
                ? 'bg-red-50/90 border-red-300 text-red-950'
                : warningCount > 0
                ? 'bg-amber-50/90 border-amber-300 text-amber-950'
                : 'bg-emerald-50/90 border-emerald-300 text-emerald-950'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              {blockingCount > 0 ? (
                <AlertTriangle className="w-5 h-5 text-red-600 shrink-0" />
              ) : warningCount > 0 ? (
                <AlertCircle className="w-5 h-5 text-amber-600 shrink-0" />
              ) : (
                <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
              )}
              <div>
                <p className="font-extrabold">
                  {blockingCount > 0
                    ? `Chưa đủ điều kiện nộp: Còn ${blockingCount} hạng mục không đạt cần khắc phục`
                    : warningCount > 0
                    ? `Đủ điều kiện nộp kèm xác nhận: Có ${warningCount} hạng mục cảnh báo cần lưu ý`
                    : 'Đạt đầy đủ kiểm tra tàu, thuyền viên, hàng hóa & giấy tờ — Đủ điều kiện gửi hồ sơ'}
                </p>
                <p className="text-[11px] opacity-85 tabular-nums mt-0.5">
                  Đạt: <strong>{passedCount}/{totalCount}</strong>
                  <span className="mx-1.5" aria-hidden="true">·</span>
                  Cảnh báo: <strong>{warningCount}</strong>
                  <span className="mx-1.5" aria-hidden="true">·</span>
                  Không đạt: <strong>{blockingCount}</strong>
                </p>
              </div>
            </div>

            <div className="w-full sm:w-auto grid grid-cols-4 sm:flex sm:items-center gap-1 p-1 bg-white/90 border border-slate-200 rounded-xl">
              <button
                type="button"
                onClick={() => setStep6RuleFilter('ALL')}
                className={`w-full sm:w-auto text-center px-2 py-1 text-[10.5px] sm:text-[11px] font-bold rounded-lg transition cursor-pointer whitespace-nowrap tabular-nums ${
                  step6RuleFilter === 'ALL'
                    ? 'bg-[#072b61] text-white'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                Tất cả ({totalCount})
              </button>
              <button
                type="button"
                onClick={() => setStep6RuleFilter('FAILED')}
                className={`w-full sm:w-auto text-center px-2 py-1 text-[10.5px] sm:text-[11px] font-bold rounded-lg transition cursor-pointer whitespace-nowrap tabular-nums ${
                  step6RuleFilter === 'FAILED'
                    ? 'bg-red-600 text-white'
                    : 'text-red-700 hover:bg-red-50'
                }`}
              >
                {isCaptain ? `Lỗi (${blockingCount})` : `Không đạt (${blockingCount})`}
              </button>
              <button
                type="button"
                onClick={() => setStep6RuleFilter('WARNING')}
                className={`w-full sm:w-auto text-center px-2 py-1 text-[10.5px] sm:text-[11px] font-bold rounded-lg transition cursor-pointer whitespace-nowrap tabular-nums ${
                  step6RuleFilter === 'WARNING'
                    ? 'bg-amber-600 text-white'
                    : 'text-amber-800 hover:bg-amber-50'
                }`}
              >
                {isCaptain ? `C.Báo (${warningCount})` : `Cảnh báo (${warningCount})`}
              </button>
              <button
                type="button"
                onClick={() => setStep6RuleFilter('PASSED')}
                className={`w-full sm:w-auto text-center px-2 py-1 text-[10.5px] sm:text-[11px] font-bold rounded-lg transition cursor-pointer whitespace-nowrap tabular-nums ${
                  step6RuleFilter === 'PASSED'
                    ? 'bg-emerald-600 text-white'
                    : 'text-emerald-700 hover:bg-emerald-50'
                }`}
              >
                Đạt ({passedCount})
              </button>
            </div>
          </div>

          {/* DANH SÁCH KẾT QUẢ KIỂM TRA: TÀU, THUYỀN VIÊN, HÀNG HÓA & GIẤY TỜ LIÊN QUAN ĐẾN THUYỀN */}
          <div className="bg-white rounded-xl sm:rounded-2xl border border-slate-200 overflow-hidden">
            <div className="overflow-x-auto">
              <table className={`w-full ${isCaptain ? 'min-w-[600px] text-[11px]' : 'min-w-[760px] text-xs'} text-left border-collapse`}>
                <thead className="bg-[#d9e8fc] text-[#07244d] text-[10.5px] font-extrabold border-b border-[#bdd5f6]">
                  <tr>
                    <th className={`${isCaptain ? 'py-2 px-2 w-9' : 'py-3 px-3 w-12'} text-center`}>STT</th>
                    <th className={`${isCaptain ? 'py-2 px-2 w-16' : 'py-3 px-3 w-20'}`}>Mã</th>
                    <th className={`${isCaptain ? 'py-2 px-2 w-[26%]' : 'py-3 px-3 w-[27%]'}`}>Hạng mục kiểm tra</th>
                    <th className={`${isCaptain ? 'py-2 px-2 w-24' : 'py-3 px-3 w-36'}`}>Kết quả</th>
                    <th className={`${isCaptain ? 'py-2 px-2' : 'py-3 px-3'}`}>Chi tiết đánh giá</th>
                    <th className={`${isCaptain ? 'py-2 px-2 w-28' : 'py-3 px-3 w-36'} text-right`}>Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {filteredItems.length === 0 ? (
                    <tr>
                      <td colSpan={6} className={`${isCaptain ? 'py-5 px-3' : 'py-8 px-4'} text-center text-slate-500 bg-white`}>
                        <p className="font-medium">Không có hạng mục kiểm tra nào thuộc trạng thái đang lọc.</p>
                        <button
                          type="button"
                          onClick={() => setStep6RuleFilter('ALL')}
                          className="mt-2 text-blue-700 hover:underline font-bold cursor-pointer"
                        >
                          Hiển thị toàn bộ {totalCount} hạng mục
                        </button>
                      </td>
                    </tr>
                  ) : (
                    groupOrder.map((grp) => {
                      const groupItems = filteredItems.filter((item) => item.groupKey === grp.key);
                      if (groupItems.length === 0) return null;

                      return (
                        <React.Fragment key={grp.key}>
                          <tr className="bg-slate-100 border-y border-slate-200">
                            <td
                              colSpan={6}
                              className={`${isCaptain ? 'py-1.5 px-2' : 'py-2 px-3'} text-[11px] font-extrabold text-[#07244d] tracking-wide`}
                            >
                              {grp.title}
                            </td>
                          </tr>
                          {groupItems.map((item) => {
                            rowSerial += 1;
                            const isFailed = item.status === 'FAILED';
                            const isWarning = item.status === 'WARNING';
                            const isEvenRow = rowSerial % 2 === 0;

                            return (
                              <tr
                                key={item.code}
                                className={
                                  isFailed
                                    ? isEvenRow
                                      ? 'bg-red-100/65 hover:bg-red-100/90 border-l-4 border-l-red-500 transition-colors'
                                      : 'bg-red-50/55 hover:bg-red-100/70 border-l-4 border-l-red-500 transition-colors'
                                    : isWarning
                                    ? isEvenRow
                                      ? 'bg-amber-100/65 hover:bg-amber-100/90 border-l-4 border-l-amber-400 transition-colors'
                                      : 'bg-amber-50/55 hover:bg-amber-100/70 border-l-4 border-l-amber-400 transition-colors'
                                    : isEvenRow
                                    ? 'bg-[#eaf2fc] hover:bg-[#dceafb] transition-colors'
                                    : 'bg-white hover:bg-blue-50/70 transition-colors'
                                }
                              >
                                <td className={`${isCaptain ? 'py-2 px-2' : 'py-3 px-3'} text-center font-semibold text-slate-500 tabular-nums align-top`}>
                                  {rowSerial}
                                </td>
                                <td className={`${isCaptain ? 'py-2 px-2' : 'py-3 px-3'} font-mono font-extrabold text-slate-800 align-top whitespace-nowrap`}>
                                  {item.code}
                                </td>
                                <td className={`${isCaptain ? 'py-2 px-2' : 'py-3 px-3'} align-top`}>
                                  <p className="font-bold text-slate-900 leading-snug">{item.title}</p>
                                  {!isCaptain && (
                                    <p className="text-[11px] text-slate-500 mt-0.5">
                                      {item.severity === 'BLOCKING' ? 'Điều kiện bắt buộc' : 'Theo dõi / Cảnh báo'}
                                    </p>
                                  )}
                                </td>
                                <td className={`${isCaptain ? 'py-2 px-2' : 'py-3 px-3'} align-top whitespace-nowrap`}>
                                  {isFailed ? (
                                    <span className="inline-flex items-center gap-1 font-extrabold text-red-700">
                                      <AlertTriangle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                                      <span>Không đạt</span>
                                    </span>
                                  ) : isWarning ? (
                                    <span className="inline-flex items-center gap-1 font-extrabold text-amber-700">
                                      <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                                      <span>Cảnh báo</span>
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 font-bold text-emerald-700">
                                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                                      <span>Đạt</span>
                                    </span>
                                  )}
                                </td>
                                <td className={`${isCaptain ? 'py-2 px-2' : 'py-3 px-3'} align-top`}>
                                  <p
                                    className={`leading-snug ${
                                      isFailed
                                        ? 'text-red-950 font-semibold'
                                        : isWarning
                                        ? 'text-amber-950 font-medium'
                                        : 'text-slate-700'
                                    }`}
                                  >
                                    {item.message}
                                  </p>
                                  {item.details && (
                                    <p className="text-[10.5px] text-slate-500 mt-0.5">{item.details}</p>
                                  )}
                                </td>
                                <td className={`${isCaptain ? 'py-2 px-2' : 'py-3 px-3'} text-right align-top whitespace-nowrap`}>
                                  {isFailed ? (
                                    <button
                                      type="button"
                                      onClick={() => handleStepChange(item.targetStep)}
                                      className="px-2 py-1 rounded-lg text-[10.5px] font-bold bg-red-600 hover:bg-red-700 text-white inline-flex items-center gap-0.5 cursor-pointer transition"
                                    >
                                      <span>Sửa {item.targetLabel}</span>
                                      <ChevronRight className="w-3 h-3" />
                                    </button>
                                  ) : isWarning ? (
                                    <button
                                      type="button"
                                      onClick={() => handleStepChange(item.targetStep)}
                                      className="px-2 py-1 rounded-lg text-[10.5px] font-bold bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 inline-flex items-center gap-0.5 cursor-pointer transition"
                                    >
                                      <span>Xem {item.targetLabel}</span>
                                      <ChevronRight className="w-3 h-3" />
                                    </button>
                                  ) : (
                                    <span className="text-[10.5px] text-slate-400 font-medium">{item.targetLabel}</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </React.Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Tóm lược hồ sơ & Xem trước 3 biểu mẫu điện tử */}
          <div className={`bg-slate-50/80 ${isCaptain ? 'rounded-xl' : 'rounded-2xl'} border border-slate-200 overflow-hidden text-xs`}>
            <div className={`${isCaptain ? 'px-3 py-2' : 'px-4 py-3'} border-b border-slate-200 flex items-center justify-between flex-wrap gap-2`}>
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-extrabold text-slate-900">
                  Tóm lược hồ sơ chuyến đi
                </span>
                <span className="text-slate-400" aria-hidden="true">·</span>
                <span className="text-blue-700 font-bold tabular-nums">
                  {activeUploadedDocuments.length} tệp đính kèm
                </span>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => {
                    setPreviewTab('GENERAL');
                    setPreviewModalOpen(true);
                  }}
                  className={`${isCaptain ? 'px-2.5 py-1 text-[11px] rounded-lg' : 'px-3 py-1.5 text-xs rounded-xl'} font-bold bg-white hover:bg-slate-100 text-blue-700 border border-slate-300 transition cursor-pointer whitespace-nowrap`}
                >
                  1. Bản khai chung
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPreviewTab('CREW');
                    setPreviewModalOpen(true);
                  }}
                  className={`${isCaptain ? 'px-2.5 py-1 text-[11px] rounded-lg' : 'px-3 py-1.5 text-xs rounded-xl'} font-bold bg-white hover:bg-slate-100 text-blue-700 border border-slate-300 transition cursor-pointer whitespace-nowrap`}
                >
                  2. DS Thuyền viên
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPreviewTab('PASSENGER');
                    setPreviewModalOpen(true);
                  }}
                  className={`${isCaptain ? 'px-2.5 py-1 text-[11px] rounded-lg' : 'px-3 py-1.5 text-xs rounded-xl'} font-bold bg-white hover:bg-slate-100 text-blue-700 border border-slate-300 transition cursor-pointer whitespace-nowrap`}
                >
                  3. DS Hành khách
                </button>
              </div>
            </div>

            <div
              className={`grid grid-cols-2 sm:grid-cols-4 ${
                isCaptain ? 'gap-x-3 gap-y-1.5 p-2.5 sm:p-3' : 'gap-x-4 gap-y-2.5 p-4'
              } bg-white text-[11px] text-slate-700 tabular-nums`}
            >
              <div>
                <span className="text-slate-500">Phương tiện: </span>
                <strong className="text-slate-900">{selectedVessel?.name || 'Chưa chọn tàu'}</strong>
              </div>
              <div>
                <span className="text-slate-500">Hành khách: </span>
                <strong className="text-slate-900">{passengers.length}/{selectedVessel?.maxPassengers ?? 0} người</strong>
              </div>
              <div>
                <span className="text-slate-500">Hàng hóa: </span>
                <strong className="text-slate-900">{cargoTons}/{selectedVessel?.maxCargoTons ?? 0} tấn</strong>
              </div>
              <div>
                <span className="text-slate-500">Thuyền viên: </span>
                <strong className="text-slate-900">{crewMembers.length} người</strong>
              </div>
              <div>
                <span className="text-slate-500">Tuyến: </span>
                <strong className="text-slate-900">{currentDraftTrip.routeName}</strong>
              </div>
              <div>
                <span className="text-slate-500">Giờ rời: </span>
                <strong className="text-slate-900">{departureHour}:{departureMinute} {formatDate(departureDate)}</strong>
              </div>
              <div>
                <span className="text-slate-500">Áo phao: </span>
                <strong className="text-slate-900">{actualLifeJackets} cái</strong>
              </div>
              <div>
                <span className="text-slate-500">Người khai: </span>
                <strong className="text-slate-900">{currentDraftTrip.actualDeclarantName}</strong>
              </div>
            </div>
          </div>

          {/* Cam kết nếu có cảnh báo */}
          {step6InspectionSummary.hasWarning && (
            <div className={`${isCaptain ? 'p-2.5' : 'p-3.5'} bg-amber-50 rounded-xl border border-amber-300 text-xs`}>
              <label className="flex items-start gap-2 cursor-pointer font-bold text-amber-950">
                <input
                  type="checkbox"
                  checked={acceptedWarningConsent}
                  onChange={(e) => setAcceptedWarningConsent(e.target.checked)}
                  className="rounded text-amber-600 focus:ring-amber-500 w-4 h-4 mt-0.5 shrink-0"
                />
                <span>
                  Tôi đã đọc và xác nhận các hạng mục cảnh báo trong danh sách kết quả kiểm tra nêu trên, cam đoan thông tin kê khai và giấy tờ đính kèm là chính xác, chịu trách nhiệm trước pháp luật.
                </span>
              </label>
            </div>
          )}

          {/* Xác nhận người khai và thiết bị */}
          <div className={`${isCaptain ? 'px-2.5 py-2 text-[11px]' : 'px-3.5 py-2.5 text-xs'} bg-slate-100 rounded-xl text-slate-600 flex items-center justify-between flex-wrap gap-2 tabular-nums`}>
            <div>
              <span>Người xác nhận: <strong className="text-slate-800">{currentDraftTrip.actualDeclarantName}</strong></span>
              <span className="mx-1.5" aria-hidden="true">·</span>
              <span>Thời điểm: <strong className="text-slate-800">{new Date().toLocaleTimeString('vi-VN')} ngày {new Date().toLocaleDateString('vi-VN')}</strong></span>
            </div>
            <span className="text-[11px] text-slate-500">
              Thiết bị: {currentDraftTrip.confirmationDevice}
            </span>
          </div>
        </div>
        );
      })()}
        </div>

        {/* FOOTER CỦA FORM CÁC BƯỚC (FLEXBOX LINH HOẠT TRÊN MOBILE & DESKTOP) */}
        <footer
          className={`bg-[#dfe1e3] border-t border-slate-300 ${
            isCaptain ? 'p-2.5 sm:p-3 gap-2' : 'p-3.5 sm:p-5 gap-3'
          } flex flex-col-reverse md:flex-row md:items-center md:justify-between`}
        >
          <div className="w-full md:w-auto flex flex-wrap items-stretch sm:items-center gap-1.5 sm:gap-2">
            {currentStep > 1 && (
              <button
                type="button"
                onClick={() => handleStepChange(currentStep - 1)}
                className={`flex-1 sm:flex-initial justify-center ${
                  isCaptain ? 'h-9 px-3 text-xs rounded-lg gap-1' : 'h-10 p-[7px] text-xs sm:text-sm rounded-xl gap-1.5 sm:gap-2'
                } font-bold text-slate-800 bg-white hover:bg-slate-100 active:bg-slate-200 flex items-center transition cursor-pointer border border-slate-300 shadow-2xs whitespace-nowrap`}
              >
                <ChevronLeft className={isCaptain ? 'w-4 h-4 shrink-0' : 'w-4 h-4 sm:w-5 sm:h-5 shrink-0'} />
                <span>{isCaptain ? `Bước ${currentStep - 1}` : `Quay lại Bước ${currentStep - 1}`}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => handleSaveDraft(true)}
              className={`flex-1 sm:flex-initial justify-center ${
                isCaptain ? 'h-9 px-3 text-xs rounded-lg gap-1' : 'h-10 p-[7px] text-xs sm:text-sm rounded-xl gap-1.5 sm:gap-2'
              } font-bold text-slate-800 bg-white hover:bg-slate-100 active:bg-slate-200 flex items-center transition cursor-pointer border border-slate-300 shadow-2xs whitespace-nowrap`}
            >
              <Save className={`${isCaptain ? 'w-4 h-4' : 'w-4 h-4 sm:w-5 sm:h-5'} text-slate-600 shrink-0`} />
              <span>Lưu nháp</span>
            </button>

            {canWithdrawExisting && (
              <button
                type="button"
                onClick={() => setShowWithdrawModal(true)}
                className={`w-full sm:w-auto justify-center ${
                  isCaptain ? 'h-9 px-3 text-xs rounded-lg gap-1' : 'h-10 p-[7px] text-xs sm:text-sm rounded-xl gap-1.5 sm:gap-2'
                } font-bold text-rose-700 bg-rose-50 hover:bg-rose-100 flex items-center transition cursor-pointer border border-rose-300 shadow-2xs whitespace-nowrap`}
              >
                <Trash2 className="w-4 h-4 shrink-0" />
                <span>Rút hồ sơ</span>
              </button>
            )}
          </div>

          <div className="w-full md:w-auto flex items-center justify-end gap-2">
            {currentStep < 6 ? (
              <button
                type="button"
                onClick={() => handleStepChange(currentStep + 1)}
                className={`w-full md:w-auto justify-center ${
                  isCaptain ? 'h-9 px-3.5 text-xs rounded-lg gap-1' : 'h-10 p-[7px] text-xs sm:text-sm rounded-xl gap-1.5 sm:gap-2'
                } font-black text-white bg-blue-600 hover:bg-blue-700 active:bg-blue-800 flex items-center border border-transparent shadow-md transition cursor-pointer whitespace-nowrap`}
              >
                <span>{isCaptain ? `Tiếp sang Bước ${currentStep + 1}` : `Tiếp tục sang Bước ${currentStep + 1}`}</span>
                <ChevronRight className={isCaptain ? 'w-4 h-4 shrink-0' : 'w-4 h-4 sm:w-5 sm:h-5 shrink-0'} />
              </button>
            ) : (
              <button
                type="button"
                disabled={step6InspectionSummary.hasBlockingFailure || isBpBlocked || isSubmittingTrip}
                onClick={() => void handleSubmitTrip()}
                className={`w-full md:w-auto justify-center ${
                  isCaptain ? 'min-h-9 px-3.5 py-1.5 text-xs rounded-lg gap-1.5' : 'min-h-10 p-[7px] text-xs sm:text-sm rounded-xl gap-2'
                } font-black text-white bg-blue-600 hover:bg-blue-700 active:bg-blue-800 disabled:bg-slate-300 disabled:cursor-not-allowed flex items-center border border-transparent shadow-lg transition cursor-pointer`}
              >
                {isSubmittingTrip ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                ) : (
                  <Send className="w-4 h-4 shrink-0" />
                )}
                <span>{isSubmittingTrip ? 'Đang lưu tệp & gửi hồ sơ...' : 'Xác nhận khai và gửi hồ sơ'}</span>
              </button>
            )}
          </div>
        </footer>
      </div>

      {/* MODAL XEM TRƯỚC BIỂU MẪU */}
      <OfficialFormsModal
        isOpen={previewModalOpen}
        onClose={() => setPreviewModalOpen(false)}
        trip={currentDraftTrip}
        vessel={selectedVessel}
        defaultTab={previewTab}
        allowUnmask={true}
        allowedTabs={isCaptain ? CAPTAIN_PREVIEW_TABS : undefined}
      />

      {/* INPUT TẢI ẢNH / PDF GIẤY CHỨNG NHẬN THUYỀN VIÊN (DÙNG CHUNG BƯỚC 2 & BƯỚC 5) */}
      <input
        ref={step5CrewUploadInputRef}
        type="file"
        accept=".pdf,.jpg,.jpeg,.png,.webp,image/*,application/pdf"
        onChange={handleStep5CrewFileSelected}
        className="hidden"
      />

      {/* MODAL XEM TRƯỚC TỆP TÀI LIỆU ĐÍNH KÈM (BƯỚC 2 & BƯỚC 5) */}
      <DocumentPreviewModal
        isOpen={Boolean(previewDocModal)}
        onClose={() => setPreviewDocModal(null)}
        title={previewDocModal ? previewDocModal.categoryName : ''}
        badgeText={previewDocModal?.isReusable ? 'Hồ sơ lưu trữ dài hạn' : 'Đính kèm chuyến'}
        fileName={previewDocModal?.fileName}
        fileType={previewDocModal?.fileType}
        fileSize={previewDocModal?.fileSize}
        uploadedAt={previewDocModal?.uploadedAt}
        note={previewDocModal?.note}
        previewUrl={previewDocModal?.previewUrl}
        storageKey={previewDocModal?.storageKey}
        serverUrl={previewDocModal?.serverUrl}
        tripNumber={getActiveDraftTripNumber()}
        docId={previewDocModal?.id}
        docCategory={previewDocModal?.category}
        canUpload={Boolean(previewDocModal)}
        onUploadFile={async (file) => {
          if (!previewDocModal) return;
          if (previewDocModal.category === 'CREW_CERTIFICATE' && previewDocModal.crewId) {
            await uploadCrewCertificateForMember(previewDocModal.crewId, file);
            setPreviewDocModal(null);
            return;
          }
          const targetCategory = previewDocModal.category;
          const saved = await fileStorageService.saveUploadedFile(
            file,
            `trip_${targetCategory.toLowerCase()}`
          );
          const docId = `DOC-${Date.now()}`;
          const draftTripNumber = getActiveDraftTripNumber();
          const srv = await dossierArchiveService.uploadDataUrlToDossier(draftTripNumber, 'giay-to', {
            fileName: saved.fileName,
            dataUrlOrBase64: saved.optimizedDataUrl,
            mimeType: saved.mimeType,
            category: targetCategory,
            categoryName: categoryNamesMap[targetCategory],
            docId,
            note: previewDocModal.note,
            uploadedByName: currentUser.fullName,
          });
          const updatedDoc: UploadedDocument = {
            ...previewDocModal,
            id: docId,
            fileName: saved.fileName,
            fileType: saved.fileType,
            fileSize: saved.fileSize,
            uploadedAt: saved.uploadedAt,
            previewUrl: undefined,
            storageKey: saved.storageKey,
            serverUrl: srv.downloadUrl,
            serverPath: srv.relativePath,
            serverStoredName: srv.storedFileName,
            serverUploadStatus: 'UPLOADED',
            serverUploadError: undefined,
            mimeType: saved.mimeType,
            aiVerification: undefined,
          };
          manuallyRemovedVesselCatsRef.current.delete(targetCategory);
          setUploadedDocuments((prev) => {
            if (
              targetCategory === 'REGISTRATION_CERT' ||
              targetCategory === 'TECH_SAFETY_CERT' ||
              targetCategory === 'CIVIL_INSURANCE'
            ) {
              return [...prev.filter((d) => d.category !== targetCategory), updatedDoc];
            }
            return [...prev.filter((d) => d.id !== previewDocModal.id), updatedDoc];
          });
          setPreviewDocModal(updatedDoc);
          setDocAiPending(updatedDoc.id, true);
          void analyzeVesselDocumentWithAi(updatedDoc, { file });
        }}
        metadata={
          previewDocModal?.validUntil
            ? [{ label: 'Hạn hiệu lực', value: previewDocModal.validUntil }]
            : []
        }
      />

      {/* KHUNG CHAT AI HƯỚNG DẪN KHAI */}
      {showAiChatDrawer && (
        <div className="fixed inset-y-0 right-0 z-50 w-full sm:w-96 bg-white shadow-2xl border-l border-[#dce8f7] flex flex-col animate-in slide-in-from-right duration-200">
          <div className="p-4 bg-gradient-to-r from-[#065fd4] via-[#0c74e8] to-[#1a8df5] text-white flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-[#fde68a]" />
              <div>
                <h3 className="text-sm font-bold">Trợ lý Hướng dẫn khai</h3>
                <p className="text-[10px] text-blue-100">Hỗ trợ nghiệp vụ an toàn hàng hải</p>
              </div>
            </div>
            <button
              onClick={() => setShowAiChatDrawer(false)}
              className="text-white/80 hover:text-white p-1.5 rounded-full hover:bg-white/15 cursor-pointer"
            >
              ✕
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-50 text-xs">
            {aiChatMessages.map((msg, idx) => (
              <div
                key={idx}
                className={`p-3 rounded-xl ${
                  msg.role === 'assistant'
                    ? 'bg-white border border-slate-200 text-slate-800 shadow-2xs'
                    : 'bg-blue-600 text-white ml-6'
                }`}
              >
                <p className="whitespace-pre-line leading-relaxed">{msg.text}</p>
              </div>
            ))}
            {isAiReplying && (
              <div className="p-3 bg-white border border-slate-200 rounded-xl text-slate-500 italic">
                Trợ lý AI đang soạn câu trả lời...
              </div>
            )}
          </div>

          <div className="p-3 border-t bg-white">
            <div className="flex gap-2">
              <input
                type="text"
                value={aiChatInput}
                onChange={(e) => setAiChatInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleSendAiChatMessage()}
                placeholder="Hỏi về cách khai, giấy tờ đính kèm, sửa lỗi..."
                className="flex-1 p-2 text-xs border border-slate-300 rounded-xl"
              />
              <button
                onClick={handleSendAiChatMessage}
                className="px-3 py-2 bg-blue-600 text-white text-xs font-bold rounded-xl hover:bg-blue-700 cursor-pointer"
              >
                Gửi
              </button>
            </div>
            <p className="text-[9px] text-slate-400 mt-1 italic text-center">
              Do AI gợi ý – người khai chịu trách nhiệm xác nhận
            </p>
          </div>
        </div>
      )}

      {/* MODAL XÁC NHẬN SAO CHÉP CHUYẾN TRƯỚC */}
      {pendingCopyTrip && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs">
          <div className="bg-white rounded-2xl p-6 max-w-md w-full shadow-2xl border border-slate-200 space-y-4 text-xs">
            <h3 className="text-sm font-extrabold text-slate-900">
              Sao chép thông tin từ chuyến {pendingCopyTrip.tripNumber}?
            </h3>
            <p className="text-slate-600 leading-relaxed">
              Hệ thống sẽ nạp lại danh sách thuyền viên ({pendingCopyTrip.crewMembers.length} người), hàng hóa ({pendingCopyTrip.cargoTons} tấn) và tự động <strong>sao chép {pendingCopyTrip.uploadedDocuments?.length || 0} tệp giấy tờ</strong> từ thư mục <span className="font-mono font-bold text-slate-800">{pendingCopyTrip.tripNumber}</span> sang thư mục hồ sơ mới <span className="font-mono font-bold text-blue-700">{getActiveDraftTripNumber()}</span> trên Server. Bạn chỉ cần cập nhật giờ xuất bến.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={isCopyingPrevTrip}
                onClick={() => setPendingCopyTrip(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-semibold cursor-pointer disabled:opacity-50"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                disabled={isCopyingPrevTrip}
                onClick={() => void handleConfirmCopyFromPreviousTrip()}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-60"
              >
                {isCopyingPrevTrip && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{isCopyingPrevTrip ? 'Đang sao chép ảnh...' : 'Đồng ý sao chép'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL XÁC NHẬN RÚT HỒ SƠ */}
      {showWithdrawModal && existingTrip && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs">
          <div className="bg-white rounded-2xl p-6 max-w-md w-full shadow-2xl border border-rose-200 space-y-4 text-xs">
            <h3 className="text-sm font-extrabold text-rose-900 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600" />
              Xác nhận rút hồ sơ {existingTrip.tripNumber}?
            </h3>
            <p className="text-slate-600 leading-relaxed">
              Hồ sơ sẽ chuyển sang trạng thái <strong>Đã rút (DA_RUT)</strong> và dừng xử lý tại Ban Quản lý Cảng / Sở.
            </p>
            <div>
              <label className="block font-bold text-slate-700 mb-1">Lý do rút hồ sơ:</label>
              <input
                type="text"
                value={withdrawReason}
                onChange={(e) => setWithdrawReason(e.target.value)}
                placeholder="VD: Đổi kế hoạch chạy tàu / Hoãn chuyến..."
                className="w-full p-2.5 border border-slate-300 rounded-xl text-xs"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowWithdrawModal(false)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-semibold cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="button"
                onClick={handleConfirmWithdraw}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl font-bold cursor-pointer"
              >
                Xác nhận rút hồ sơ
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL THÊM HÀNH KHÁCH (BƯỚC 3) */}
      {showAddPaxForm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="add-passenger-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              closeAddPassengerModal();
            }
          }}
        >
          <div className="bg-white rounded-2xl w-full max-w-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
            {/* Header modal */}
            <div className="px-6 py-4 bg-[#f4f8ff] border-b border-slate-200 flex items-start justify-between gap-4 shrink-0">
              <div className="min-w-0">
                <h3
                  id="add-passenger-modal-title"
                  className="text-base font-extrabold text-[#07244d] flex items-center gap-2"
                >
                  <UserCheck className="w-5 h-5 text-blue-600 shrink-0" />
                  <span>Thêm hành khách vào chuyến</span>
                </h3>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-600 tabular-nums">
                  <span>Hành khách số #{passengers.length + 1}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Hiện có <strong className="text-slate-900">{passengers.length}</strong> /{' '}
                    <strong className="text-slate-900">{selectedVessel?.maxPassengers || 0}</strong> khách
                  </span>
                  {selectedVessel && passengers.length >= selectedVessel.maxPassengers && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-bold text-red-600">
                        {passengers.length > selectedVessel.maxPassengers
                          ? `Đang vượt ${passengers.length - selectedVessel.maxPassengers} chỗ`
                          : 'Đã đạt giới hạn sức chở tàu'}
                      </span>
                    </>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={closeAddPassengerModal}
                aria-label="Đóng cửa sổ thêm hành khách"
                className="p-2 -mr-1 -mt-1 text-slate-400 hover:text-slate-700 hover:bg-slate-200/70 rounded-xl transition cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Body form */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleAddPassenger(false);
              }}
              className="flex flex-col flex-1 min-h-0"
            >
              <div className="px-6 py-5 overflow-y-auto space-y-5 text-xs">
                {paxFormError && (
                  <div className="px-3.5 py-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 font-semibold flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{paxFormError}</span>
                  </div>
                )}

                {/* Nhóm 1: Thông tin định danh */}
                <div className="space-y-3.5">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <h4 className="text-xs font-bold text-[#07244d]">1. Thông tin định danh</h4>
                    <span className="text-[11px] text-slate-400">Các trường có dấu (*) là bắt buộc</span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3.5">
                    <div className="sm:col-span-8">
                      <label htmlFor="pax-full-name" className="block font-semibold text-slate-700 mb-1.5">
                        Họ và tên <span className="text-rose-600">*</span>
                      </label>
                      <input
                        id="pax-full-name"
                        ref={newPaxNameInputRef}
                        type="text"
                        value={newPaxName}
                        onChange={(e) => {
                          setNewPaxName(e.target.value);
                          if (paxFormError) setPaxFormError('');
                        }}
                        placeholder="VD: Nguyễn Văn An"
                        className="w-full px-3.5 py-2.5 text-sm font-bold text-slate-900 border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 transition"
                      />
                    </div>

                    <div className="sm:col-span-4">
                      <div className="flex items-center justify-between mb-1.5">
                        <label htmlFor="pax-birth-date" className="font-semibold text-slate-700">
                          Ngày / Năm sinh
                        </label>
                      </div>
                      <input
                        id="pax-birth-date"
                        type="text"
                        value={newPaxBirthDate}
                        onChange={(e) => {
                          setNewPaxBirthDate(e.target.value);
                          if (paxFormError) setPaxFormError('');
                        }}
                        placeholder="VD: 10/10/1980 hoặc 1980"
                        className="w-full px-3.5 py-2.5 text-sm font-semibold tabular-nums text-slate-900 border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 transition"
                      />
                    </div>

                    <div className="sm:col-span-6">
                      <span className="block font-semibold text-slate-700 mb-1.5">Giới tính</span>
                      <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl border border-slate-200">
                        {(
                          [
                            { value: 'NAM', label: 'Nam' },
                            { value: 'NU', label: 'Nữ' },
                            { value: 'KHAC', label: 'Khác' },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setNewPaxGender(opt.value)}
                            className={`py-2 text-xs font-bold rounded-lg transition cursor-pointer whitespace-nowrap ${
                              newPaxGender === opt.value
                                ? 'bg-white text-[#07244d] shadow-2xs ring-1 ring-slate-200'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="sm:col-span-6">
                      <span className="block font-semibold text-slate-700 mb-1.5">Quốc tịch / Phân loại</span>
                      <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-xl border border-slate-200">
                        <button
                          type="button"
                          onClick={() => {
                            setNewPaxIsForeigner(false);
                            setNewPaxNationality('');
                          }}
                          className={`py-2 px-2 text-xs font-bold rounded-lg transition cursor-pointer whitespace-nowrap ${
                            !newPaxIsForeigner
                              ? 'bg-white text-[#07244d] shadow-2xs ring-1 ring-slate-200'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          Việt Nam
                        </button>
                        <button
                          type="button"
                          onClick={() => setNewPaxIsForeigner(true)}
                          className={`py-2 px-2 text-xs font-bold rounded-lg transition cursor-pointer whitespace-nowrap ${
                            newPaxIsForeigner
                              ? 'bg-white text-purple-800 shadow-2xs ring-1 ring-purple-200'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          Nước ngoài
                        </button>
                      </div>
                      {newPaxIsForeigner && (
                        <input
                          type="text"
                          value={newPaxNationality}
                          onChange={(e) => setNewPaxNationality(e.target.value)}
                          placeholder="Nhập quốc tịch (VD: Hàn Quốc, Nhật Bản...)"
                          className="mt-2 w-full px-3 py-2 text-xs text-slate-900 border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 transition"
                        />
                      )}
                    </div>
                  </div>
                </div>

                {/* Nhóm 2: Giấy tờ & Liên hệ */}
                <div className="space-y-3.5">
                  <div className="border-b border-slate-100 pb-2">
                    <h4 className="text-xs font-bold text-[#07244d]">2. Giấy tờ tùy thân &amp; Liên hệ</h4>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div>
                      <label htmlFor="pax-id-number" className="block font-semibold text-slate-700 mb-1.5">
                        {newPaxIsForeigner ? 'Số Hộ chiếu' : 'Số CCCD / CMND'}
                      </label>
                      <input
                        id="pax-id-number"
                        type="text"
                        value={newPaxIdNumber}
                        onChange={(e) => setNewPaxIdNumber(e.target.value)}
                        placeholder={newPaxIsForeigner ? 'VD: C12345678' : 'VD: 051085001234'}
                        className="w-full px-3.5 py-2.5 text-sm font-mono tabular-nums text-slate-900 border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 transition"
                      />
                    </div>

                    <div>
                      <label htmlFor="pax-phone" className="block font-semibold text-slate-700 mb-1.5">
                        Số điện thoại liên hệ
                      </label>
                      <input
                        id="pax-phone"
                        type="tel"
                        value={newPaxPhone}
                        onChange={(e) => setNewPaxPhone(e.target.value)}
                        placeholder="VD: 0988123456"
                        className="w-full px-3.5 py-2.5 text-sm font-mono tabular-nums text-slate-900 border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 transition"
                      />
                    </div>
                  </div>
                </div>

                {/* Nhóm 3: Địa chỉ & Ghi chú */}
                <div className="space-y-3.5">
                  <div className="border-b border-slate-100 pb-2">
                    <h4 className="text-xs font-bold text-[#07244d]">3. Địa chỉ lưu trú &amp; Ghi chú</h4>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3.5">
                    <div className="sm:col-span-7">
                      <label htmlFor="pax-address" className="block font-semibold text-slate-700 mb-1.5">
                        Địa chỉ thường trú / Lưu trú
                      </label>
                      <input
                        id="pax-address"
                        type="text"
                        value={newPaxAddress}
                        onChange={(e) => setNewPaxAddress(e.target.value)}
                        placeholder="VD: Thôn Tây, Lý Sơn, Quảng Ngãi"
                        className="w-full px-3.5 py-2.5 text-sm text-slate-900 border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 transition"
                      />
                    </div>

                    <div className="sm:col-span-5">
                      <label htmlFor="pax-notes" className="block font-semibold text-slate-700 mb-1.5">
                        Ghi chú (tùy chọn)
                      </label>
                      <input
                        id="pax-notes"
                        type="text"
                        value={newPaxNotes}
                        onChange={(e) => setNewPaxNotes(e.target.value)}
                        placeholder="VD: Khách du lịch, đi cùng trẻ em..."
                        className="w-full px-3.5 py-2.5 text-sm text-slate-900 border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 transition"
                      />
                    </div>
                  </div>
                </div>

                {/* Theo dõi nhanh các hành khách vừa thêm trong phiên nhập hiện tại */}
                {sessionAddedPax.length > 0 && (
                  <div className="pt-3 border-t border-slate-200">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs font-bold text-emerald-700 flex items-center gap-1.5">
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        Đã thêm trong phiên này ({sessionAddedPax.length})
                      </span>
                      <span className="text-[11px] text-slate-500">
                        Tiếp tục nhập người tiếp theo hoặc bấm Đóng khi hoàn tất
                      </span>
                    </div>
                    <div className="max-h-28 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100">
                      {sessionAddedPax.map((added, i) => (
                        <div
                          key={added.id}
                          className={`px-3 py-1.5 flex items-center justify-between gap-2 text-xs ${
                            i % 2 === 0 ? 'bg-white' : 'bg-[#f1f6fd]/60'
                          }`}
                        >
                          <div className="min-w-0 truncate">
                            <span className="font-bold text-slate-900">{added.fullName}</span>
                            <span className="text-slate-500 ml-2 tabular-nums">
                              · {added.birthDate || (added.birthYear > 0 ? added.birthYear : '—')} · {added.nationality || 'Việt Nam'}{added.idNumber ? ` · ${added.idNumber}` : ''}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRemovePassenger(added.id)}
                            className="text-slate-400 hover:text-red-600 p-1 rounded cursor-pointer shrink-0"
                            title="Bỏ hành khách này"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Footer modal */}
              <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0">
                <div className="text-xs text-slate-600 tabular-nums">
                  {selectedVessel ? (
                    passengers.length < selectedVessel.maxPassengers ? (
                      <span>
                        Còn trống{' '}
                        <strong className="text-emerald-700">
                          {selectedVessel.maxPassengers - passengers.length} chỗ
                        </strong>{' '}
                        trên tàu {selectedVessel.name}
                      </span>
                    ) : (
                      <span className="font-semibold text-amber-700">
                        Đã đủ/vượt sức chở tàu ({passengers.length}/{selectedVessel.maxPassengers} khách)
                      </span>
                    )
                  ) : (
                    <span>Chưa chọn phương tiện</span>
                  )}
                </div>

                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={closeAddPassengerModal}
                    className="px-4 py-2.5 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 rounded-xl transition cursor-pointer whitespace-nowrap shrink-0"
                  >
                    Đóng
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAddPassenger(true)}
                    className="px-4 py-2.5 text-xs font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-xl transition cursor-pointer whitespace-nowrap shrink-0 flex items-center gap-1.5"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Lưu &amp; thêm tiếp</span>
                  </button>
                  <button
                    type="submit"
                    className="px-5 py-2.5 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-xl shadow-xs transition cursor-pointer whitespace-nowrap shrink-0 flex items-center gap-1.5"
                  >
                    <Check className="w-4 h-4" />
                    <span>Lưu hành khách</span>
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL XÁC NHẬN XÓA HỒ SƠ NHÁP */}
      {showDeleteDraftModal && existingTrip && (
        <div
          onClick={() => setShowDeleteDraftModal(false)}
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
                  <strong className="text-slate-900">{existingTrip.tripNumber}</strong> của tàu{' '}
                  <strong className="text-slate-900">{existingTrip.vesselName}</strong>? Thao tác này không thể hoàn tác.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setShowDeleteDraftModal(false)}
                className="px-4 py-2 rounded-xl text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 transition cursor-pointer"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                onClick={() => {
                  const res = repository.deleteDraftTrip(existingTrip.id, currentUser);
                  setShowDeleteDraftModal(false);
                  if (res.success) {
                    try {
                      sessionStorage.setItem(
                        'vrsb_workflow_completed_msg',
                        `Đã xóa hồ sơ nháp ${existingTrip.tripNumber} (${existingTrip.vesselName}).`
                      );
                    } catch {
                      // ignore
                    }
                    onNavigate('trips');
                  } else {
                    showToast('error', res.error || 'Không thể xóa hồ sơ nháp.');
                  }
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-extrabold text-white bg-rose-600 hover:bg-rose-700 transition cursor-pointer shadow-xs"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Xóa hồ sơ nháp</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
