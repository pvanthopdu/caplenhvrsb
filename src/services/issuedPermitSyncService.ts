/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import { jsPDF } from 'jspdf';
import { auth, db, OperationType, FirestoreErrorInfo } from '../firebase';
import { TripRecord } from '../types';
import { sessionManager } from './sessionManager';
import { dossierArchiveService } from './dossierArchiveService';
import { fileStorageService } from './fileStorageService';

export interface IssuedPermitFirestoreDoc {
  tripId: string;
  tripNumber: string;
  orderNumber: string;
  issuedAt: string;
  orderValidUntil?: string;
  signerName?: string;
  fileName: string;
  mimeType: string;
  serverUrl?: string;
  serverPath?: string;
  fileDataUrl?: string;
  publishedByUid: string;
  publishedByEmail: string;
  publishedByName?: string;
}

export interface ResolvedIssuedPermitFile {
  blob: Blob;
  blobUrl: string;
  mimeType: string;
  fileName: string;
  isImage: boolean;
  isPdf: boolean;
  source: 'SERVER' | 'FIRESTORE' | 'INLINE_DATA' | 'LOCAL_CACHE' | 'SERVER_ARCHIVE_DISCOVERY';
  cleanup: () => void;
}

// Giữ dưới ngưỡng 1 MiB của tài liệu Firestore (tệp PDF/ảnh <= ~620 KB nhị phân)
const MAX_FIRESTORE_FILE_DATA_URL_CHARS = 840_000;

function logPermitSyncError(
  error: unknown,
  operationType: OperationType,
  path: string
): void {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Issued Permit Sync Error: ', JSON.stringify(errInfo));
}

function sanitizeStr(val: string | undefined, maxLen: number): string {
  return (val || '').trim().slice(0, maxLen);
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Không thể đọc dữ liệu tệp Giấy phép.'));
      }
    };
    reader.onerror = () => reject(new Error('Lỗi đọc dữ liệu tệp Giấy phép.'));
    reader.readAsDataURL(blob);
  });
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  try {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx < 0) return null;
    const header = dataUrl.slice(0, commaIdx);
    const body = dataUrl.slice(commaIdx + 1);
    const mimeMatch = header.match(/^data:([^;]+)/i);
    const mimeType = mimeMatch?.[1] || 'application/pdf';
    if (/;base64$/i.test(header)) {
      const binary = atob(body);
      const len = binary.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new Blob([bytes], { type: mimeType });
    }
    return new Blob([decodeURIComponent(body)], { type: mimeType });
  } catch {
    return null;
  }
}

function isValidFirestoreDocId(id: string): boolean {
  return Boolean(id && id.length <= 128 && /^[a-zA-Z0-9_-]+$/.test(id));
}

function permitCacheKey(tripId: string): string {
  return `issued_permit_${tripId}`;
}

export async function cacheIssuedPermitLocally(
  tripId: string,
  fileOrDataUrl: File | Blob | string | null | undefined
): Promise<void> {
  if (!tripId || !fileOrDataUrl) return;
  try {
    let dataUrl = '';
    if (typeof fileOrDataUrl === 'string') {
      if (fileOrDataUrl.startsWith('data:')) {
        dataUrl = fileOrDataUrl;
      }
    } else {
      dataUrl = await blobToDataUrl(fileOrDataUrl);
    }
    if (dataUrl) {
      await fileStorageService.cacheFileInIndexedDB(permitCacheKey(tripId), dataUrl);
    }
  } catch {
    // ignore cache errors
  }
}

async function fetchAuthorizedBlob(url: string): Promise<Blob | null> {
  if (!url) return null;
  const doFetch = async () =>
    fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: {
        ...sessionManager.getSessionHeaders(),
      },
    });
  try {
    let res = await doFetch();
    if (res.status === 401 && auth.currentUser) {
      try {
        const idToken = await auth.currentUser.getIdToken();
        if (idToken) {
          await sessionManager.createServerSession(idToken);
          res = await doFetch();
        }
      } catch {
        // Bỏ qua nếu không thể làm mới phiên, tiếp tục fallback sang cache/Firestore
      }
    }
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json') || contentType.includes('text/html')) {
      return null;
    }
    const blob = await res.blob();
    if (!blob || blob.size === 0) return null;
    return blob;
  } catch {
    return null;
  }
}

function makeResolvedFromBlob(
  blob: Blob,
  fileName: string,
  source: ResolvedIssuedPermitFile['source']
): ResolvedIssuedPermitFile {
  const mimeType =
    blob.type && blob.type !== 'application/octet-stream'
      ? blob.type
      : fileName.toLowerCase().endsWith('.png')
      ? 'image/png'
      : /\.(jpe?g)$/i.test(fileName)
      ? 'image/jpeg'
      : /\.webp$/i.test(fileName)
      ? 'image/webp'
      : 'application/pdf';
  const normalizedBlob =
    blob.type === mimeType ? blob : new Blob([blob], { type: mimeType });
  const blobUrl = URL.createObjectURL(normalizedBlob);
  const isImage = mimeType.startsWith('image/');
  const isPdf = mimeType === 'application/pdf' || (!isImage && fileName.toLowerCase().endsWith('.pdf'));
  return {
    blob: normalizedBlob,
    blobUrl,
    mimeType,
    fileName,
    isImage,
    isPdf,
    source,
    cleanup: () => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Lưu bản phát hành bất biến vào Firestore `/issued_permits/{tripId}` để đồng bộ
 * cho mọi nhóm tài khoản liên quan (Chủ tàu, BQL Cảng, Sở Xây dựng, Biên phòng).
 */
export async function publishIssuedPermitToFirestore(
  trip: TripRecord,
  options: {
    file?: File | Blob | null;
    fileDataUrl?: string | null;
    fileName?: string;
    mimeType?: string;
    serverUrl?: string;
    serverPath?: string;
    publishedByName?: string;
  }
): Promise<{ synced: boolean; embeddedFile: boolean }> {
  const tripId = sanitizeStr(trip.id, 128);
  let resolvedDataUrl = '';
  if (options.fileDataUrl && options.fileDataUrl.startsWith('data:')) {
    resolvedDataUrl = options.fileDataUrl;
  } else if (options.file) {
    try {
      resolvedDataUrl = await blobToDataUrl(options.file);
    } catch {
      resolvedDataUrl = '';
    }
  }
  if (tripId && resolvedDataUrl) {
    await cacheIssuedPermitLocally(tripId, resolvedDataUrl);
  }

  const fbUser = auth.currentUser;
  if (!fbUser || !fbUser.email || !fbUser.emailVerified) {
    return { synced: false, embeddedFile: false };
  }
  if (!isValidFirestoreDocId(tripId)) {
    return { synced: false, embeddedFile: false };
  }

  const docPath = `issued_permits/${tripId}`;
  const docRef = doc(db, 'issued_permits', tripId);

  try {
    // Bản ghi bất biến: nếu đã tồn tại thì không ghi đè
    const existingSnap = await getDoc(docRef);
    if (existingSnap.exists()) {
      return {
        synced: true,
        embeddedFile: Boolean(existingSnap.data()?.fileDataUrl),
      };
    }

    // Nếu là tệp ảnh vượt ngưỡng Firestore, tự động nén tối ưu để đảm bảo đồng bộ được lên Firestore
    if (
      resolvedDataUrl.length > MAX_FIRESTORE_FILE_DATA_URL_CHARS &&
      options.file instanceof File &&
      options.file.type.startsWith('image/')
    ) {
      try {
        const optimized = await fileStorageService.optimizeDocumentImageFile(options.file);
        if (optimized.dataUrl && optimized.dataUrl.length <= MAX_FIRESTORE_FILE_DATA_URL_CHARS) {
          resolvedDataUrl = optimized.dataUrl;
        }
      } catch {
        // giữ nguyên
      }
    }

    const fileName = sanitizeStr(
      options.fileName ||
        trip.issuedPdfName ||
        trip.officeSubmissionRecord?.issuedPdfName ||
        `GiayPhep_${trip.tripNumber}.pdf`,
      260
    );
    const mimeType = sanitizeStr(
      options.mimeType ||
        (options.file instanceof File && options.file.type) ||
        (resolvedDataUrl.match(/^data:([^;]+)/i)?.[1] ?? 'application/pdf'),
      100
    );

    const payload: Record<string, unknown> = {
      tripId,
      tripNumber: sanitizeStr(trip.tripNumber, 64),
      orderNumber: sanitizeStr(trip.orderNumber || trip.tripNumber, 128),
      issuedAt: sanitizeStr(trip.issuedAt || new Date().toISOString(), 64),
      fileName,
      mimeType,
      publishedByUid: fbUser.uid,
      publishedByEmail: fbUser.email.toLowerCase(),
      createdAt: serverTimestamp(),
    };

    if (trip.orderValidUntil) {
      payload.orderValidUntil = sanitizeStr(trip.orderValidUntil, 64);
    }
    if (trip.approvedByName) {
      payload.signerName = sanitizeStr(trip.approvedByName, 150);
    }
    const serverUrl = sanitizeStr(
      options.serverUrl ||
        (trip.issuedPdfUrl && trip.issuedPdfUrl.startsWith('/api/dossiers/')
          ? trip.issuedPdfUrl
          : ''),
      500
    );
    if (serverUrl) {
      payload.serverUrl = serverUrl;
    }
    const serverPath = sanitizeStr(options.serverPath || trip.issuedPdfServerPath, 500);
    if (serverPath) {
      payload.serverPath = serverPath;
    }
    if (options.publishedByName) {
      payload.publishedByName = sanitizeStr(options.publishedByName, 150);
    }

    let embeddedFile = false;
    if (
      resolvedDataUrl &&
      resolvedDataUrl.startsWith('data:') &&
      resolvedDataUrl.length <= MAX_FIRESTORE_FILE_DATA_URL_CHARS
    ) {
      payload.fileDataUrl = resolvedDataUrl;
      embeddedFile = true;
    }

    await setDoc(docRef, payload);
    return { synced: true, embeddedFile };
  } catch (error) {
    logPermitSyncError(error, OperationType.CREATE, docPath);
    return { synced: false, embeddedFile: false };
  }
}

export async function fetchIssuedPermitFromFirestore(
  tripId: string
): Promise<IssuedPermitFirestoreDoc | null> {
  if (!auth.currentUser || !auth.currentUser.emailVerified) return null;
  const cleanId = sanitizeStr(tripId, 128);
  if (!isValidFirestoreDocId(cleanId)) return null;

  const docPath = `issued_permits/${cleanId}`;
  try {
    const snap = await getDoc(doc(db, 'issued_permits', cleanId));
    if (!snap.exists()) return null;
    return snap.data() as IssuedPermitFirestoreDoc;
  } catch (error) {
    logPermitSyncError(error, OperationType.GET, docPath);
    return null;
  }
}

/**
 * Truy xuất tệp Giấy phép đã tải lên (PDF / ảnh có dấu đỏ) cho mọi tài khoản liên quan:
 * 1) Tải từ Server `/api/dossiers/...` kèm X-Session-Token
 * 2) Dự phòng từ Firestore `/issued_permits/{tripId}` (đồng bộ đa thiết bị / sau restart)
 * 3) Dự phòng từ DataURL nhúng trên hồ sơ
 * 4) Tự dò tệp `ISSUED_ORDER_PDF` trong thư mục `lenh-cap-phep/` của hồ sơ trên Server
 */
export async function resolveIssuedPermitFile(
  trip: TripRecord
): Promise<ResolvedIssuedPermitFile | null> {
  const defaultName =
    trip.issuedPdfName ||
    trip.officeSubmissionRecord?.issuedPdfName ||
    `GiayPhep_${trip.tripNumber}.pdf`;

  const candidateUrl =
    trip.issuedPdfUrl || trip.officeSubmissionRecord?.issuedPdfUrl || '';

  // 1. Nếu là đường dẫn API Server -> tải kèm header phiên đăng nhập (tự làm mới phiên nếu 401)
  if (candidateUrl && candidateUrl.startsWith('/api/dossiers/')) {
    const blob = await fetchAuthorizedBlob(candidateUrl);
    if (blob) {
      void cacheIssuedPermitLocally(trip.id, blob);
      return makeResolvedFromBlob(blob, defaultName, 'SERVER');
    }
  }

  // 2. Kiểm tra bộ đệm cục bộ IndexedDB (dự phòng tức thời khi máy chủ khởi động lại)
  if (trip.id) {
    try {
      const cachedDataUrl = await fileStorageService.readCachedFileFromIndexedDB(
        permitCacheKey(trip.id)
      );
      if (cachedDataUrl && cachedDataUrl.startsWith('data:')) {
        const blob = dataUrlToBlob(cachedDataUrl);
        if (blob && blob.size > 0) {
          return makeResolvedFromBlob(blob, defaultName, 'LOCAL_CACHE');
        }
      }
    } catch {
      // bỏ qua lỗi đọc IndexedDB
    }
  }

  // 3. Nếu là DataURL trực tiếp trên hồ sơ
  if (candidateUrl && candidateUrl.startsWith('data:')) {
    const blob = dataUrlToBlob(candidateUrl);
    if (blob && blob.size > 0) {
      return makeResolvedFromBlob(blob, defaultName, 'INLINE_DATA');
    }
  }

  // 4. Kiểm tra bản ghi bất biến đã đồng bộ trên Firestore `/issued_permits/{tripId}`
  const fsRecord = await fetchIssuedPermitFromFirestore(trip.id);
  if (fsRecord) {
    const fsName = fsRecord.fileName || defaultName;
    if (fsRecord.serverUrl && fsRecord.serverUrl !== candidateUrl) {
      const serverBlob = await fetchAuthorizedBlob(fsRecord.serverUrl);
      if (serverBlob) {
        void cacheIssuedPermitLocally(trip.id, serverBlob);
        return makeResolvedFromBlob(serverBlob, fsName, 'SERVER');
      }
    }
    if (fsRecord.fileDataUrl && fsRecord.fileDataUrl.startsWith('data:')) {
      const blob = dataUrlToBlob(fsRecord.fileDataUrl);
      if (blob && blob.size > 0) {
        void cacheIssuedPermitLocally(trip.id, fsRecord.fileDataUrl);
        return makeResolvedFromBlob(blob, fsName, 'FIRESTORE');
      }
    }
  }

  // 5. Dò trực tiếp tệp PDF phát hành trong thư mục `lenh-cap-phep/` trên Server
  if (trip.tripNumber) {
    const archive = await dossierArchiveService.getDossierArchive(trip.tripNumber);
    const pdfEntry =
      archive?.files?.find(
        (f) => f.subFolder === 'lenh-cap-phep' && f.category === 'ISSUED_ORDER_PDF'
      ) ||
      archive?.files?.find(
        (f) =>
          f.subFolder === 'lenh-cap-phep' &&
          (f.mimeType === 'application/pdf' ||
            f.mimeType.startsWith('image/') ||
            f.storedFileName.toLowerCase().endsWith('.pdf'))
      );
    if (pdfEntry?.downloadUrl) {
      const blob = await fetchAuthorizedBlob(pdfEntry.downloadUrl);
      if (blob) {
        void cacheIssuedPermitLocally(trip.id, blob);
        return makeResolvedFromBlob(
          blob,
          pdfEntry.originalFileName || pdfEntry.storedFileName || defaultName,
          'SERVER_ARCHIVE_DISCOVERY'
        );
      }
    }
  }

  // 6. Đường dẫn HTTP/HTTPS bên ngoài nếu có
  if (candidateUrl && /^https?:\/\//i.test(candidateUrl)) {
    const blob = await fetchAuthorizedBlob(candidateUrl);
    if (blob) {
      return makeResolvedFromBlob(blob, defaultName, 'SERVER');
    }
  }

  return null;
}

function ensurePdfFileName(rawName: string | undefined, fallbackTripNumber: string): string {
  const base = (rawName || `GiayPhep_${fallbackTripNumber}`).trim();
  const stripped = base.replace(/\.(pdf|png|jpe?g|webp|gif|docx?)$/i, '');
  return `${stripped || `GiayPhep_${fallbackTripNumber}`}.pdf`;
}

async function saveImageBlobAsPdf(blobUrl: string, pdfFileName: string): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width || 1240;
        const h = img.naturalHeight || img.height || 1754;
        const orientation = w > h ? 'landscape' : 'portrait';
        const pdf = new jsPDF({ orientation, unit: 'mm', format: 'a4' });
        const pageW = pdf.internal.pageSize.getWidth();
        const pageH = pdf.internal.pageSize.getHeight();
        const margin = 6;
        const maxW = pageW - margin * 2;
        const maxH = pageH - margin * 2;
        const ratio = Math.min(maxW / w, maxH / h);
        const drawW = w * ratio;
        const drawH = h * ratio;
        const offsetX = (pageW - drawW) / 2;
        const offsetY = (pageH - drawH) / 2;

        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(false);
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const jpegData = canvas.toDataURL('image/jpeg', 0.92);
        pdf.addImage(jpegData, 'JPEG', offsetX, offsetY, drawW, drawH);
        pdf.save(pdfFileName);
        resolve(true);
      } catch {
        resolve(false);
      }
    };
    img.onerror = () => resolve(false);
    img.src = blobUrl;
  });
}

/**
 * Tải xuống tệp Giấy phép đã phân giải ở định dạng PDF duy nhất.
 */
export async function downloadResolvedPermitPdf(
  resolved: ResolvedIssuedPermitFile,
  trip: TripRecord
): Promise<boolean> {
  const pdfFileName = ensurePdfFileName(resolved.fileName, trip.tripNumber);
  try {
    if (resolved.isImage && !resolved.isPdf) {
      return await saveImageBlobAsPdf(resolved.blobUrl, pdfFileName);
    }
    const a = document.createElement('a');
    a.href = resolved.blobUrl;
    a.download = pdfFileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    return true;
  } catch {
    return false;
  }
}

/**
 * Tải xuống trực tiếp tệp Giấy phép có dấu đỏ đã phát hành dưới dạng file PDF (gửi kèm token phiên / đọc từ Firestore)
 */
export async function downloadResolvedPermitFile(trip: TripRecord): Promise<boolean> {
  const resolved = await resolveIssuedPermitFile(trip);
  if (!resolved) return false;
  try {
    const ok = await downloadResolvedPermitPdf(resolved, trip);
    window.setTimeout(() => resolved.cleanup(), 2000);
    return ok;
  } catch {
    resolved.cleanup();
    return false;
  }
}
