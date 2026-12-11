/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CrewCertificateAttachment,
  CrewMember,
  TripRecord,
  UploadedDocument,
  UserAccount,
} from '../types';
import { formatDate } from '../utils/formatters';
import { normalizeStatus } from '../utils/userPermissions';
import { fileStorageService } from './fileStorageService';
import { repository } from './repository';

export type CrewCertDecisionStatus =
  | 'REUSE_VALID'
  | 'UPLOADED_IN_STEP5'
  | 'EXPIRED_REQUIRE_UPLOAD'
  | 'MISSING_REQUIRE_UPLOAD';

export interface TripCrewMemberInput {
  crewId: string;
  fullName: string;
  positionTitle: string;
  certNumber: string;
  certExpireDate: string;
  nationality?: string;
  birthDate?: string;
  birthPlace?: string;
  passportNumber?: string;
  isTemporary?: boolean;
}

export interface CrewCertCheckResult {
  crewId: string;
  fullName: string;
  positionTitle: string;
  certNumber: string;
  effectiveExpireDate: string;
  status: CrewCertDecisionStatus;
  canReuse: boolean;
  requiresStep5Upload: boolean;
  hasPreviouslySubmitted: boolean;
  isExpired: boolean;
  isExpiringSoon: boolean;
  reasonText: string;
  matchedCatalogCrew?: CrewMember;
  reusableAttachment?: CrewCertificateAttachment;
  currentStep5Doc?: UploadedDocument;
}

export function getTodayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function isDocMissingOnServer(
  doc?: Pick<UploadedDocument, 'serverUrl' | 'storageKey' | 'previewUrl' | 'serverUploadStatus'> | null
): boolean {
  if (!doc) return false;
  if (doc.serverUploadStatus === 'MISSING_ON_SERVER') {
    return true;
  }
  const hasLocal = Boolean(doc.storageKey || (doc.previewUrl && doc.previewUrl.startsWith('data:')));
  return Boolean(doc.serverUrl && fileStorageService.isServerUrlKnownMissing(doc.serverUrl) && !hasLocal);
}

export function isDocServerUploadFailed(
  doc?: Pick<UploadedDocument, 'serverUrl' | 'storageKey' | 'serverUploadStatus'> | null
): boolean {
  if (!doc) return false;
  return doc.serverUploadStatus === 'FAILED' || (Boolean(doc.storageKey) && !doc.serverUrl);
}

export function hasLiveDocFile(
  doc?: Pick<UploadedDocument, 'serverUrl' | 'storageKey' | 'previewUrl' | 'serverUploadStatus'> | null
): boolean {
  if (!doc) return false;
  if (isDocMissingOnServer(doc)) return false;
  return Boolean(
    (doc.serverUrl && !fileStorageService.isServerUrlKnownMissing(doc.serverUrl)) ||
      doc.storageKey ||
      (doc.previewUrl && doc.previewUrl.startsWith('data:'))
  );
}

function normalizeTextForDocMatch(value?: string): string {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function doesDocMatchCrewMember(
  doc: UploadedDocument,
  cm: Pick<TripCrewMemberInput, 'crewId' | 'fullName' | 'certNumber'>,
  matchedCatalogCrew?: CrewMember
): boolean {
  if (doc.category !== 'CREW_CERTIFICATE') return false;
  if (doc.crewId && (doc.crewId === cm.crewId || (matchedCatalogCrew?.id && doc.crewId === matchedCatalogCrew.id))) {
    return true;
  }
  const cleanCert = (cm.certNumber || '').trim().toLowerCase();
  if (cleanCert && cleanCert.length >= 4 && cleanCert !== 'cc-vr-sb-tạm' && doc.note?.toLowerCase().includes(cleanCert)) {
    return true;
  }
  const cleanName = normalizeTextForDocMatch(cm.fullName);
  if (cleanName && cleanName.length >= 5) {
    const fileNorm = normalizeTextForDocMatch(doc.fileName);
    const noteNorm = normalizeTextForDocMatch(doc.note);
    if (fileNorm.includes(cleanName) || noteNorm.includes(cleanName)) {
      return true;
    }
  }
  return false;
}

export function computeCrewCertStatus(
  certExpireDate: string,
  todayStr = getTodayIsoDate()
): CrewMember['status'] {
  if (!certExpireDate) return 'ACTIVE';
  if (certExpireDate < todayStr) return 'EXPIRED';
  const expTime = new Date(certExpireDate).getTime();
  const todayTime = new Date(todayStr).getTime();
  if (!isNaN(expTime) && !isNaN(todayTime)) {
    const diffDays = (expTime - todayTime) / (1000 * 3600 * 24);
    if (diffDays <= 30) return 'EXPIRING_SOON';
  }
  return 'ACTIVE';
}

function findMatchingCatalogCrew(
  cm: TripCrewMemberInput,
  crewCatalog: CrewMember[]
): CrewMember | undefined {
  if (cm.crewId && !cm.crewId.startsWith('TEMP-')) {
    const byId = crewCatalog.find((c) => c.id === cm.crewId);
    if (byId) return byId;
  }
  const cleanCert = (cm.certNumber || '').trim().toLowerCase();
  if (cleanCert && cleanCert !== 'cc-vr-sb-tạm') {
    const byCert = crewCatalog.find(
      (c) => c.certNumber.trim().toLowerCase() === cleanCert
    );
    if (byCert) return byCert;
  }
  const cleanName = (cm.fullName || '').trim().toLowerCase();
  if (cleanName) {
    const byName = crewCatalog.find(
      (c) => c.fullName.trim().toLowerCase() === cleanName
    );
    if (byName) return byName;
  }
  return undefined;
}

function findPriorTripCertSubmission(
  cm: TripCrewMemberInput,
  matchedCatalogCrew: CrewMember | undefined,
  previousTrips: TripRecord[],
  currentTripId?: string
): {
  doc?: UploadedDocument;
  certExpireDate?: string;
  hadApprovedOrSubmittedTrip: boolean;
} {
  const targetCrewId = matchedCatalogCrew?.id || cm.crewId;
  const targetCert = (cm.certNumber || '').trim().toLowerCase();
  const targetName = (cm.fullName || '').trim().toLowerCase();

  let foundDoc: UploadedDocument | undefined;
  let foundExpireDate: string | undefined;
  let hadApprovedOrSubmittedTrip = false;

  const sortedTrips = [...previousTrips].sort((a, b) =>
    (b.scheduledDepartureTime || '').localeCompare(a.scheduledDepartureTime || '')
  );

  for (const trip of sortedTrips) {
    if (currentTripId && trip.id === currentTripId) continue;
    const normalized = normalizeStatus(trip.status);
    if (
      normalized === 'NHAP' ||
      normalized === 'DA_RUT' ||
      normalized === 'KHONG_CHAP_THUAN' ||
      normalized === 'THU_HOI'
    ) {
      continue;
    }

    const matchingMember = trip.crewMembers?.find(
      (m) =>
        (targetCrewId && m.crewId === targetCrewId) ||
        (targetCert && m.certNumber.trim().toLowerCase() === targetCert) ||
        (targetName && m.fullName.trim().toLowerCase() === targetName)
    );

    if (matchingMember) {
      // Nếu người khai đổi sang số bằng mới chưa từng nộp trước đó, không coi là đã nộp
      const certMatches =
        !targetCert ||
        matchingMember.certNumber.trim().toLowerCase() === targetCert;

      if (certMatches) {
        hadApprovedOrSubmittedTrip = true;
        if (!foundExpireDate || matchingMember.certExpireDate > foundExpireDate) {
          foundExpireDate = matchingMember.certExpireDate;
        }
      }
    }

    const matchingDocs = (trip.uploadedDocuments || []).filter(
      (d) =>
        doesDocMatchCrewMember(d, cm, matchedCatalogCrew) &&
        !isDocMissingOnServer(d) &&
        !isDocServerUploadFailed(d)
    );
    const matchingDoc =
      matchingDocs.find((d) => hasLiveDocFile(d)) || matchingDocs[0];

    if (matchingDoc) {
      const matchingHasFile = hasLiveDocFile(matchingDoc);
      const foundHasFile = hasLiveDocFile(foundDoc);
      if (!foundDoc || (matchingHasFile && !foundHasFile)) {
        foundDoc = matchingDoc;
      }
    }
  }

  return {
    doc: foundDoc,
    certExpireDate: foundExpireDate,
    hadApprovedOrSubmittedTrip,
  };
}

/**
 * Đánh giá tình trạng chứng chỉ cho từng thuyền viên trong hồ sơ chuyến:
 * - Nếu đã nộp trước đó (trong danh mục có tệp hoặc đã được duyệt/nộp ở chuyến trước với cùng số bằng) VÀ còn hạn VÀ tệp không bị mất trên máy chủ -> TỰ ĐỘNG DÙNG LẠI (`REUSE_VALID`).
 * - Nếu đã nộp trong Bước 5 của hồ sơ hiện tại VÀ còn hạn VÀ tệp không bị lỗi/mất trên máy chủ -> HỢP LỆ (`UPLOADED_IN_STEP5`).
 * - Nếu ĐÃ HẾT HẠN, CHƯA NỘP TRƯỚC ĐÓ, hoặc TỆP KHÔNG CÒN TRÊN MÁY CHỦ -> YÊU CẦU CUNG CẤP/TẢI LẠI Ở BƯỚC 5 (`EXPIRED_REQUIRE_UPLOAD` / `MISSING_REQUIRE_UPLOAD`).
 */
export function evaluateCrewMemberCertificate(
  cm: TripCrewMemberInput,
  crewCatalog: CrewMember[],
  previousTrips: TripRecord[],
  currentUploadedDocs: UploadedDocument[],
  currentTripId?: string,
  todayStr = getTodayIsoDate()
): CrewCertCheckResult {
  const matchedCatalog = findMatchingCatalogCrew(cm, crewCatalog);
  const prior = findPriorTripCertSubmission(cm, matchedCatalog, previousTrips, currentTripId);

  // Tìm tất cả tệp CREW_CERTIFICATE đang có trong hồ sơ hiện tại cho thuyền viên này
  const matchingCurrentDocs = currentUploadedDocs.filter((d) =>
    doesDocMatchCrewMember(d, cm, matchedCatalog)
  );
  const manualStep5Docs = matchingCurrentDocs.filter((d) => !d.id.startsWith('DOC-CREW-'));
  const healthyManualStep5Doc = manualStep5Docs.find(
    (d) => !isDocMissingOnServer(d) && !isDocServerUploadFailed(d)
  );
  const healthyAutoDoc = matchingCurrentDocs.find(
    (d) => d.id.startsWith('DOC-CREW-') && !isDocMissingOnServer(d) && !isDocServerUploadFailed(d)
  );
  const brokenCurrentDoc = matchingCurrentDocs.find(
    (d) => isDocMissingOnServer(d) || isDocServerUploadFailed(d)
  );

  // Tệp đại diện cho Bước 5 (ưu tiên tệp mới tải lên còn sống; nếu chỉ còn tệp lỗi/404 thì giữ để hiển thị đúng cảnh báo & nút tải lại)
  const step5Doc = healthyManualStep5Doc || manualStep5Docs[0];
  const activeCurrentDoc = healthyManualStep5Doc || healthyAutoDoc || brokenCurrentDoc;

  // Đồng bộ ngày hết hạn mới nhất giữa dòng khai báo và danh mục hệ thống
  const catalogCertMatches =
    matchedCatalog &&
    (!cm.certNumber ||
      matchedCatalog.certNumber.trim().toLowerCase() === cm.certNumber.trim().toLowerCase());

  const effectiveExpireDate =
    cm.certExpireDate ||
    (catalogCertMatches ? matchedCatalog?.certExpireDate : '') ||
    prior.certExpireDate ||
    '';

  const isExpired = !effectiveExpireDate || effectiveExpireDate < todayStr;
  let isExpiringSoon = false;
  if (!isExpired && effectiveExpireDate) {
    const diffDays =
      (new Date(effectiveExpireDate).getTime() - new Date(todayStr).getTime()) /
      (1000 * 3600 * 24);
    isExpiringSoon = diffDays <= 30;
  }

  const rawCatalogDoc = matchedCatalog?.certDocument;
  const catalogDoc =
    rawCatalogDoc && !isDocMissingOnServer(rawCatalogDoc) ? rawCatalogDoc : undefined;
  const catalogDocHasFile = hasLiveDocFile(catalogDoc);
  const priorDoc = prior.doc && !isDocMissingOnServer(prior.doc) ? prior.doc : undefined;
  const priorDocHasFile = hasLiveDocFile(priorDoc);

  const currentDocIsBroken =
    Boolean(activeCurrentDoc) &&
    !healthyManualStep5Doc &&
    !healthyAutoDoc &&
    (isDocMissingOnServer(activeCurrentDoc) || isDocServerUploadFailed(activeCurrentDoc));

  // Nếu tệp gắn với thuyền viên trên hồ sơ hiện tại đang bị 404/mất trên máy chủ hoặc lỗi đồng bộ,
  // KHÔNG cho hiện trạng thái xanh (REUSE_VALID / UPLOADED_IN_STEP5) để đồng nhất 100% giữa Bước 5 và Bước 6.
  if (currentDocIsBroken && activeCurrentDoc) {
    const missingOnSrv = isDocMissingOnServer(activeCurrentDoc);
    return {
      crewId: cm.crewId,
      fullName: cm.fullName,
      positionTitle: cm.positionTitle,
      certNumber: cm.certNumber,
      effectiveExpireDate,
      status: isExpired ? 'EXPIRED_REQUIRE_UPLOAD' : 'MISSING_REQUIRE_UPLOAD',
      canReuse: false,
      requiresStep5Upload: true,
      hasPreviouslySubmitted: false,
      isExpired,
      isExpiringSoon: !isExpired && isExpiringSoon,
      reasonText: missingOnSrv
        ? `Tệp chứng chỉ (${activeCurrentDoc.fileName}) không còn trên máy chủ — Vui lòng bấm Tải lại để bổ sung ảnh/PDF mới.`
        : `Tệp chứng chỉ (${activeCurrentDoc.fileName}) chưa lưu được lên máy chủ — Vui lòng bấm Thử lưu lại hoặc chọn tải lại tệp.`,
      matchedCatalogCrew: matchedCatalog,
      reusableAttachment: undefined,
      currentStep5Doc: activeCurrentDoc,
    };
  }

  const hasCatalogAttachment = Boolean(
    catalogCertMatches &&
      (catalogDocHasFile || (catalogDoc?.fileName && !catalogDoc.serverUrl))
  );
  const hasPriorTripDoc = Boolean(priorDoc);
  const hasPreviouslySubmitted =
    !cm.isTemporary &&
    (hasCatalogAttachment ||
      hasPriorTripDoc ||
      (Boolean(catalogCertMatches) &&
        prior.hadApprovedOrSubmittedTrip &&
        !isDocMissingOnServer(rawCatalogDoc)));

  const reusableAttachment: CrewCertificateAttachment | undefined =
    catalogDoc && catalogCertMatches && (catalogDocHasFile || !priorDocHasFile)
      ? catalogDoc
      : priorDoc
      ? {
          storageKey: priorDoc.storageKey,
          fileName: priorDoc.fileName,
          fileType: priorDoc.fileType,
          mimeType:
            priorDoc.mimeType || (priorDoc.fileType === 'PDF' ? 'application/pdf' : 'image/jpeg'),
          fileSize: priorDoc.fileSize,
          uploadedAt: priorDoc.uploadedAt,
          previewUrl: priorDoc.previewUrl,
          serverUrl: priorDoc.serverUrl,
          serverPath: priorDoc.serverPath,
          note: priorDoc.note,
        }
      : catalogDoc && catalogCertMatches
      ? catalogDoc
      : undefined;

  if (healthyManualStep5Doc && !isExpired) {
    return {
      crewId: cm.crewId,
      fullName: cm.fullName,
      positionTitle: cm.positionTitle,
      certNumber: cm.certNumber,
      effectiveExpireDate,
      status: 'UPLOADED_IN_STEP5',
      canReuse: false,
      requiresStep5Upload: false,
      hasPreviouslySubmitted,
      isExpired: false,
      isExpiringSoon,
      reasonText: `Đã tải lên giấy chứng nhận (${healthyManualStep5Doc.fileName}) • Còn hạn đến ${formatDate(effectiveExpireDate)} — Đã lưu để tự động đọc lại cho các chuyến sau.`,
      matchedCatalogCrew: matchedCatalog,
      reusableAttachment,
      currentStep5Doc: healthyManualStep5Doc,
    };
  }

  if (hasPreviouslySubmitted && !isExpired) {
    return {
      crewId: cm.crewId,
      fullName: cm.fullName,
      positionTitle: cm.positionTitle,
      certNumber: cm.certNumber,
      effectiveExpireDate,
      status: 'REUSE_VALID',
      canReuse: true,
      requiresStep5Upload: false,
      hasPreviouslySubmitted: true,
      isExpired: false,
      isExpiringSoon,
      reasonText: `Hệ thống đã có giấy chứng nhận (còn hạn đến ${formatDate(effectiveExpireDate)}) — Tự động đọc lại, không cần cung cấp lại.`,
      matchedCatalogCrew: matchedCatalog,
      reusableAttachment,
      currentStep5Doc: step5Doc,
    };
  }

  if (isExpired) {
    return {
      crewId: cm.crewId,
      fullName: cm.fullName,
      positionTitle: cm.positionTitle,
      certNumber: cm.certNumber,
      effectiveExpireDate,
      status: 'EXPIRED_REQUIRE_UPLOAD',
      canReuse: false,
      requiresStep5Upload: true,
      hasPreviouslySubmitted,
      isExpired: true,
      isExpiringSoon: false,
      reasonText: effectiveExpireDate
        ? `Giấy chứng nhận đã hết hạn ngày ${formatDate(effectiveExpireDate)} — Vui lòng cập nhật hạn mới & tải ảnh/file PDF mới ngay tại Bước 2 (hoặc Bước 5).`
        : 'Chưa có ngày hết hạn giấy chứng nhận hợp lệ — Vui lòng bổ sung và tải ảnh/file PDF.',
      matchedCatalogCrew: matchedCatalog,
      reusableAttachment,
      currentStep5Doc: step5Doc,
    };
  }

  return {
    crewId: cm.crewId,
    fullName: cm.fullName,
    positionTitle: cm.positionTitle,
    certNumber: cm.certNumber,
    effectiveExpireDate,
    status: 'MISSING_REQUIRE_UPLOAD',
    canReuse: false,
    requiresStep5Upload: true,
    hasPreviouslySubmitted: false,
    isExpired: false,
    isExpiringSoon,
    reasonText:
      'Hệ thống chưa có giấy chứng nhận lưu trước đó — Vui lòng tải ảnh hoặc file PDF giấy chứng nhận ngay tại Bước 2 (hoặc Bước 5).',
    matchedCatalogCrew: matchedCatalog,
    reusableAttachment,
    currentStep5Doc: step5Doc,
  };
}

export function evaluateAllCrewCertificates(
  crewMembers: TripCrewMemberInput[],
  crewCatalog: CrewMember[],
  previousTrips: TripRecord[],
  currentUploadedDocs: UploadedDocument[],
  currentTripId?: string,
  todayStr = getTodayIsoDate()
): CrewCertCheckResult[] {
  return crewMembers.map((cm) =>
    evaluateCrewMemberCertificate(
      cm,
      crewCatalog,
      previousTrips,
      currentUploadedDocs,
      currentTripId,
      todayStr
    )
  );
}

/**
 * Sinh các bản ghi UploadedDocument cho toàn bộ thuyền viên có chứng chỉ hợp lệ ĐÃ NỘP TRƯỚC ĐÓ & CÒN HẠN.
 * Các thuyền viên hết hạn hoặc chưa nộp trước đó sẽ KHÔNG được sinh tự động mà yêu cầu nộp mới ở Bước 5.
 */
export function buildReusableCrewDocuments(
  checks: CrewCertCheckResult[]
): UploadedDocument[] {
  return checks
    .filter((c) => c.canReuse)
    .map((c) => {
      const att =
        c.reusableAttachment && !isDocMissingOnServer(c.reusableAttachment)
          ? c.reusableAttachment
          : undefined;
      const crewId = c.matchedCatalogCrew?.id || c.crewId;
      const safeName = (c.fullName || 'ThuyenVien').replace(/\s+/g, '_');
      return {
        id: `DOC-CREW-${crewId}`,
        category: 'CREW_CERTIFICATE' as const,
        categoryName: `Chứng chỉ ${c.positionTitle || 'thuyền viên'}`,
        fileName: att?.fileName || `ChungChi_${c.positionTitle.replace(/\s+/g, '')}_${safeName}.pdf`,
        fileType: att?.fileType || 'PDF',
        fileSize: att?.fileSize || '850 KB',
        uploadedAt: att?.uploadedAt || 'Hồ sơ lưu trữ điện tử',
        previewUrl: att?.serverUrl ? undefined : att?.previewUrl,
        storageKey: att?.storageKey,
        serverUrl: att?.serverUrl,
        serverPath: att?.serverPath,
        mimeType: att?.mimeType,
        crewId,
        isRequired: true,
        isReusable: true,
        reusableSource: 'CREW' as const,
        validUntil: formatDate(c.effectiveExpireDate),
        note:
          att?.note ||
          `${c.positionTitle}: ${c.fullName} • Số bằng ${c.certNumber} • Còn hạn đến ${formatDate(c.effectiveExpireDate)}`,
        aiVerification: att?.aiVerification,
      };
    });
}

/**
 * Đồng bộ toàn bộ thuyền viên & chứng chỉ từ hồ sơ chuyến về Danh mục Thuyền viên của hệ thống.
 */
export function syncTripCrewAndCertificatesToSystem(
  crewMembers: TripCrewMemberInput[],
  vesselId: string,
  uploadedDocuments: UploadedDocument[],
  currentUser: UserAccount
): void {
  const catalog = repository.getCrew();
  const todayStr = getTodayIsoDate();

  crewMembers.forEach((cm) => {
    if (!cm.fullName || !cm.fullName.trim()) return;

    const existing = findMatchingCatalogCrew(cm, catalog);
    const matchingStep5Docs = uploadedDocuments.filter(
      (d) =>
        doesDocMatchCrewMember(d, cm, existing) &&
        !isDocMissingOnServer(d) &&
        !isDocServerUploadFailed(d)
    );
    const matchingStep5Doc =
      matchingStep5Docs.find((d) => !d.id.startsWith('DOC-CREW-') && hasLiveDocFile(d)) ||
      matchingStep5Docs.find((d) => hasLiveDocFile(d)) ||
      matchingStep5Docs[0];

    const posLower = (cm.positionTitle || '').toLowerCase();
    const inferredPos: CrewMember['position'] = posLower.includes('thuyền trưởng')
      ? 'CAPTAIN'
      : posLower.includes('máy trưởng')
      ? 'CHIEF_ENGINEER'
      : posLower.includes('thợ máy')
      ? 'ENGINEER_ASSISTANT'
      : 'DECKHAND';

    const isAiNameMismatch = matchingStep5Doc?.aiVerification?.nameMatchStatus === 'MISMATCH';
    const nextAttachment: CrewCertificateAttachment | undefined =
      matchingStep5Doc &&
      !isAiNameMismatch &&
      hasLiveDocFile(matchingStep5Doc)
        ? {
            storageKey: matchingStep5Doc.storageKey,
            fileName: matchingStep5Doc.fileName,
            fileType: matchingStep5Doc.fileType,
            mimeType:
              matchingStep5Doc.mimeType ||
              (matchingStep5Doc.fileType === 'PDF' ? 'application/pdf' : 'image/jpeg'),
            fileSize: matchingStep5Doc.fileSize,
            uploadedAt: matchingStep5Doc.uploadedAt,
            uploadedByName: currentUser.fullName,
            uploadedByRole: currentUser.role,
            previewUrl: matchingStep5Doc.serverUrl ? undefined : matchingStep5Doc.previewUrl,
            serverUrl: matchingStep5Doc.serverUrl,
            serverPath: matchingStep5Doc.serverPath,
            note: matchingStep5Doc.note,
            aiVerification: matchingStep5Doc.aiVerification,
          }
        : existing?.certDocument && !isDocMissingOnServer(existing.certDocument)
        ? existing.certDocument
        : undefined;

    const updatedRecord: CrewMember = {
      id: existing?.id || (cm.crewId && !cm.crewId.startsWith('TEMP-') ? cm.crewId : `CREW-${Date.now()}-${Math.floor(Math.random() * 1000)}`),
      fullName: cm.fullName.trim(),
      citizenId: existing?.citizenId || cm.passportNumber || '051000000000',
      phone: existing?.phone || '0900000000',
      position: existing?.position || inferredPos,
      positionTitle: cm.positionTitle || existing?.positionTitle || 'Thủy thủ',
      nationality: cm.nationality || existing?.nationality || 'Việt Nam',
      birthDate: cm.birthDate || existing?.birthDate,
      birthPlace: cm.birthPlace || existing?.birthPlace,
      passportNumber: cm.passportNumber || existing?.passportNumber,
      certNumber: (cm.certNumber || existing?.certNumber || '').trim(),
      certType: existing?.certType || `Chứng chỉ ${cm.positionTitle || 'Thuyền viên'} VR-SB`,
      certExpireDate: cm.certExpireDate || existing?.certExpireDate || '',
      assignedVesselId: existing?.assignedVesselId || vesselId,
      isTemporary: false,
      status: computeCrewCertStatus(cm.certExpireDate || existing?.certExpireDate || '', todayStr),
      certDocument: nextAttachment,
    };

    if (existing) {
      const unchanged =
        existing.fullName === updatedRecord.fullName &&
        existing.positionTitle === updatedRecord.positionTitle &&
        existing.certNumber === updatedRecord.certNumber &&
        existing.certExpireDate === updatedRecord.certExpireDate &&
        existing.status === updatedRecord.status &&
        existing.nationality === updatedRecord.nationality &&
        existing.birthDate === updatedRecord.birthDate &&
        existing.birthPlace === updatedRecord.birthPlace &&
        existing.passportNumber === updatedRecord.passportNumber &&
        existing.certDocument?.storageKey === updatedRecord.certDocument?.storageKey &&
        existing.certDocument?.serverUrl === updatedRecord.certDocument?.serverUrl &&
        existing.certDocument?.fileName === updatedRecord.certDocument?.fileName &&
        existing.certDocument?.aiVerification?.checkedAt ===
          updatedRecord.certDocument?.aiVerification?.checkedAt;
      if (unchanged) {
        return;
      }
    }

    repository.saveCrew(updatedRecord);
  });
}
