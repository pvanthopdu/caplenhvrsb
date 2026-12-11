/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';

export type DossierSubFolder = 'giay-to' | 'lenh-cap-phep';

export interface ArchivedFileEntry {
  id: string;
  subFolder: DossierSubFolder;
  storedFileName: string;
  originalFileName: string;
  mimeType: string;
  sizeBytes: number;
  relativePath: string;
  downloadUrl: string;
  category?: string;
  categoryName?: string;
  docId?: string;
  note?: string;
  uploadedAt: string;
  uploadedByName?: string;
}

export interface DossierManifest {
  tripNumber: string;
  tripId?: string;
  vesselName?: string;
  vesselRegNumber?: string;
  orderNumber?: string;
  status?: string;
  folderName: string;
  createdAt: string;
  updatedAt: string;
  lastSyncedBy?: string;
  files: ArchivedFileEntry[];
}

export interface DossierFolderDetails {
  tripNumber: string;
  folderName: string;
  storageRoot: string;
  folderPath: string;
  exists: boolean;
  manifest: DossierManifest | null;
  hasTripJson: boolean;
  hasIncomingDossierJson: boolean;
  hasOrderInfoJson: boolean;
  files: ArchivedFileEntry[];
  totalSizeBytes: number;
}

export interface DossierFolderSummary {
  tripNumber: string;
  folderName: string;
  tripId?: string;
  vesselName?: string;
  vesselRegNumber?: string;
  orderNumber?: string;
  status?: string;
  filesCount: number;
  documentsCount: number;
  ordersCount: number;
  totalSizeBytes: number;
  updatedAt: string;
}

export const MAX_SERVER_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB

export class IssuedPermitLockedError extends Error {
  public readonly code = 'ISSUED_PERMIT_LOCKED';
  constructor(
    message = 'Giấy phép đã được phát hành chính thức và khóa bất biến. Không thể thay thế hoặc xóa tệp giấy phép.'
  ) {
    super(message);
    this.name = 'IssuedPermitLockedError';
  }
}

export class FileReferencedByOtherDossierError extends Error {
  public readonly code = 'FILE_REFERENCED_BY_OTHER_DOSSIER';
  public readonly referencingDossiers: string[];
  constructor(referencingDossiers: string[]) {
    super(
      `Không thể xóa tệp vì đang được hồ sơ khác sử dụng (${referencingDossiers.join(', ')}).`
    );
    this.name = 'FileReferencedByOtherDossierError';
    this.referencingDossiers = referencingDossiers;
  }
}

export function parseDossierDownloadUrl(rawUrl?: string): {
  tripNumber: string;
  subFolder: DossierSubFolder;
  fileName: string;
} | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  const match = trimmed.match(/^\/api\/dossiers\/([^/?#]+)\/files\/(giay-to|lenh-cap-phep)\/([^/?#]+)$/i);
  if (!match) return null;
  try {
    const tripNumber = decodeURIComponent(match[1]);
    const subFolder = sanitizeSubFolder(match[2].toLowerCase());
    const fileName = decodeURIComponent(match[3]);
    return { tripNumber, subFolder, fileName };
  } catch {
    return null;
  }
}

const ISSUED_LOCKED_STATUSES = new Set([
  'ISSUED',
  'COMPLETED',
  'EXPIRED',
  'DA_CAP_PHEP',
  'DA_XUAT_BEN',
  'DA_CAP_BEN',
  'HET_HIEU_LUC',
  'TAM_GIU_BIEN_PHONG',
  'THU_HOI',
]);

const ALLOWED_EXTENSION_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

const INLINE_SAFE_EXTENSIONS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp']);

export function resolveDossierStorageRoot(customRoot?: string): string {
  const configured = customRoot || process.env.DOSSIER_STORAGE_DIR || 'data/ho-so-chuyen';
  return path.resolve(process.cwd(), configured);
}

/**
 * Chuẩn hóa mã hồ sơ làm tên thư mục an toàn trên Server (giữ nguyên cấu trúc VD: HS-2026-0001).
 */
export function sanitizeDossierCode(rawCode: string): string {
  if (typeof rawCode !== 'string') {
    throw new Error('Mã hồ sơ không hợp lệ.');
  }
  const trimmed = rawCode.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    throw new Error('Mã hồ sơ không được để trống.');
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed.includes('\0')) {
    throw new Error('Mã hồ sơ chứa ký tự đường dẫn không hợp lệ.');
  }
  const cleaned = trimmed
    .replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+/, '');

  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.length > 80) {
    throw new Error('Mã hồ sơ chứa ký tự không hợp lệ để đặt tên thư mục.');
  }
  return cleaned;
}

export function sanitizeSubFolder(rawFolder: string): DossierSubFolder {
  if (rawFolder === 'giay-to' || rawFolder === 'lenh-cap-phep') {
    return rawFolder;
  }
  throw new Error('Thư mục con không hợp lệ (chỉ chấp nhận "giay-to" hoặc "lenh-cap-phep").');
}

function removeVietnameseDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

export function sanitizeStoredFileName(rawName: string): string {
  if (typeof rawName !== 'string') {
    throw new Error('Tên tệp không hợp lệ.');
  }
  const trimmedName = rawName.trim();
  if (
    trimmedName.includes('/') ||
    trimmedName.includes('\\') ||
    trimmedName.includes('..') ||
    trimmedName.includes('\0')
  ) {
    throw new Error('Tên tệp không được chứa ký tự đường dẫn hoặc "..".');
  }
  const base = path.basename(trimmedName).replace(/[\x00-\x1f\x7f]/g, '');
  if (!base || base === '.' || base === '..') {
    throw new Error('Tên tệp không được để trống.');
  }

  const extRaw = path.extname(base).toLowerCase();
  const stemRaw = extRaw ? base.slice(0, base.length - extRaw.length) : base;

  const cleanStem =
    removeVietnameseDiacritics(stemRaw)
      .replace(/\s+/g, '_')
      .replace(/[^A-Za-z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 90) || 'tai_lieu';

  const cleanExt = extRaw.replace(/[^a-z0-9.]/g, '');
  const result = `${cleanStem}${cleanExt}`;
  if (!result || result.startsWith('.')) {
    throw new Error('Tên tệp sau chuẩn hóa không hợp lệ.');
  }
  return result;
}

export function resolveConfinedPath(baseDir: string, ...segments: string[]): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Đường dẫn tệp vượt quá phạm vi thư mục lưu trữ cho phép.');
  }
  return resolvedTarget;
}

function validateUploadExtensionAndMime(
  fileName: string,
  _requestedMime?: string
): { ext: string; mimeType: string; isInlineSafe: boolean } {
  const ext = path.extname(fileName).toLowerCase();
  const mappedMime = ALLOWED_EXTENSION_MIME[ext];
  if (!mappedMime) {
    throw new Error(
      'Định dạng tệp không được hỗ trợ lưu trữ trên Server (chỉ hỗ trợ PDF, JPG, PNG, WEBP, DOC, DOCX).'
    );
  }
  return {
    ext,
    mimeType: mappedMime,
    isInlineSafe: INLINE_SAFE_EXTENSIONS.has(ext),
  };
}

function decodeBase64Content(input: string): Buffer {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('Nội dung tệp tải lên bị trống.');
  }
  const trimmed = input.trim();
  let b64 = trimmed;
  if (trimmed.startsWith('data:')) {
    const commaIdx = trimmed.indexOf(',');
    if (commaIdx === -1) {
      throw new Error('Định dạng Data URL không hợp lệ.');
    }
    b64 = trimmed.slice(commaIdx + 1);
  }
  const normalized = b64.replace(/\s+/g, '');
  const buf = Buffer.from(normalized, 'base64');
  if (buf.length === 0) {
    throw new Error('Dữ liệu tệp không hợp lệ.');
  }
  if (buf.length > MAX_SERVER_UPLOAD_BYTES) {
    throw new Error('Dung lượng tệp vượt quá giới hạn tối đa 15 MB.');
  }
  return buf;
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export class DossierStorageService {
  private readonly storageRoot: string;

  constructor(customRoot?: string) {
    this.storageRoot = resolveDossierStorageRoot(customRoot);
  }

  public getStorageRoot(): string {
    return this.storageRoot;
  }

  private getDossierDir(rawTripNumber: string): { folderName: string; dirPath: string } {
    const folderName = sanitizeDossierCode(rawTripNumber);
    const dirPath = resolveConfinedPath(this.storageRoot, folderName);
    return { folderName, dirPath };
  }

  public async ensureDossierFolder(rawTripNumber: string): Promise<{ folderName: string; dirPath: string }> {
    const { folderName, dirPath } = this.getDossierDir(rawTripNumber);
    await fs.mkdir(resolveConfinedPath(dirPath, 'giay-to'), { recursive: true });
    await fs.mkdir(resolveConfinedPath(dirPath, 'lenh-cap-phep'), { recursive: true });
    return { folderName, dirPath };
  }

  private async readOrInitManifest(
    folderName: string,
    dirPath: string
  ): Promise<DossierManifest> {
    const manifestPath = resolveConfinedPath(dirPath, 'manifest.json');
    const existing = await readJsonSafe<DossierManifest>(manifestPath);
    if (existing && Array.isArray(existing.files)) {
      return existing;
    }
    const now = new Date().toISOString();
    return {
      tripNumber: folderName,
      folderName,
      createdAt: now,
      updatedAt: now,
      files: [],
    };
  }

  private async isIssuedPermitLocked(dirPath: string): Promise<boolean> {
    const [tripWrap, orderInfo] = await Promise.all([
      readJsonSafe<{ trip?: Record<string, any> }>(resolveConfinedPath(dirPath, 'ho-so-chuyen.json')),
      readJsonSafe<Record<string, any>>(resolveConfinedPath(dirPath, 'lenh-cap-phep', 'thong-tin-lenh.json')),
    ]);
    const tripStatus = String(tripWrap?.trip?.status || orderInfo?.status || '').trim();
    if (ISSUED_LOCKED_STATUSES.has(tripStatus)) {
      return true;
    }
    return Boolean(
      (tripWrap?.trip?.issuedAt && (tripWrap?.trip?.issuedPdfUrl || tripWrap?.trip?.issuedPdfName)) ||
        (orderInfo?.issuedAt && (orderInfo?.signedPdfServerUrl || orderInfo?.signedPdfFileName))
    );
  }

  private async hasPermitBinaryFiles(dirPath: string): Promise<boolean> {
    const permitDir = resolveConfinedPath(dirPath, 'lenh-cap-phep');
    const entries = await fs.readdir(permitDir).catch(() => []);
    for (const name of entries) {
      if (name.endsWith('.json') || name.startsWith('.')) continue;
      const st = await fs.stat(resolveConfinedPath(permitDir, name)).catch(() => null);
      if (st?.isFile()) return true;
    }
    return false;
  }

  /**
   * Đồng bộ dữ liệu hồ sơ chuyến (JSON) + thông tin lệnh cấp phép vào thư mục <root>/<mã_hồ_sơ>/
   */
  public async syncTripArchive(
    rawTripNumber: string,
    params: {
      trip: Record<string, any>;
      incomingDossier?: Record<string, any> | null;
      actorEmail?: string;
      actorName?: string;
    }
  ): Promise<DossierFolderDetails> {
    const { trip, incomingDossier, actorEmail, actorName } = params;
    if (!trip || typeof trip !== 'object') {
      throw new Error('Thiếu dữ liệu hồ sơ chuyến để đồng bộ.');
    }

    const { folderName, dirPath } = await this.ensureDossierFolder(rawTripNumber);
    const now = new Date().toISOString();

    const nowDate = new Date(now);
    const retentionUntilDate = new Date(nowDate);
    retentionUntilDate.setFullYear(retentionUntilDate.getFullYear() + 5);
    const anonymizeAfterDate = new Date(nowDate);
    anonymizeAfterDate.setMonth(anonymizeAfterDate.getMonth() + 12);
    const storagePolicy = {
      retentionYears: 5,
      retentionUntil: retentionUntilDate.toISOString(),
      anonymizePersonalDataAfterMonths: 12,
      anonymizeAfterDate: anonymizeAfterDate.toISOString(),
      regulation:
        'Lưu trữ hồ sơ 5 năm theo quy định chứng từ hàng hải & ẩn danh dữ liệu cá nhân sau 12 tháng theo Nghị định 356/2025/NĐ-CP',
    };

    const sanitizedTripForJson: Record<string, any> = {
      ...trip,
      ...(Array.isArray(trip.uploadedDocuments)
        ? {
            uploadedDocuments: trip.uploadedDocuments.map((doc: any) => {
              if (!doc || typeof doc !== 'object') return doc;
              if (typeof doc.previewUrl === 'string' && doc.previewUrl.startsWith('data:')) {
                const { previewUrl: _removed, ...rest } = doc;
                return rest;
              }
              return doc;
            }),
          }
        : {}),
    };

    const tripJsonPath = resolveConfinedPath(dirPath, 'ho-so-chuyen.json');
    await writeJsonAtomic(tripJsonPath, {
      archivedAt: now,
      archivedBy: actorName || actorEmail || 'Hệ thống',
      dossierCode: folderName,
      storagePolicy,
      trip: sanitizedTripForJson,
    });

    if (incomingDossier && typeof incomingDossier === 'object') {
      const incomingPath = resolveConfinedPath(dirPath, 'ho-so-den.json');
      await writeJsonAtomic(incomingPath, {
        archivedAt: now,
        dossierCode: folderName,
        storagePolicy,
        incomingDossier,
      });
    }

    // Lưu bản ghi JSON thông tin Lệnh/Giấy phép rời cảng khi đã duyệt dự thảo hoặc phát hành giấy phép
    const phase4Pdf = Array.isArray(trip.internalPhases) ? trip.internalPhases[3] : undefined;
    const hasPermitOrApproval = Boolean(
      trip.orderNumber ||
        trip.issuedAt ||
        trip.approvedAt ||
        trip.deptApprovedAt ||
        trip.issuedPdfName ||
        trip.issuedPdfUrl ||
        phase4Pdf?.uploadedPdfName
    );
    if (hasPermitOrApproval) {
      const orderInfoPath = resolveConfinedPath(dirPath, 'lenh-cap-phep', 'thong-tin-lenh.json');
      const existingOrder = await readJsonSafe<Record<string, any>>(orderInfoPath);
      const existingLocked = Boolean(
        existingOrder &&
          (ISSUED_LOCKED_STATUSES.has(String(existingOrder.status || '')) ||
            (existingOrder.issuedAt && (existingOrder.signedPdfServerUrl || existingOrder.signedPdfFileName)))
      );

      await writeJsonAtomic(orderInfoPath, {
        tripNumber: trip.tripNumber || folderName,
        orderNumber: existingLocked && existingOrder?.orderNumber ? existingOrder.orderNumber : trip.orderNumber || null,
        status: trip.status || existingOrder?.status || null,
        vesselName: existingLocked && existingOrder?.vesselName ? existingOrder.vesselName : trip.vesselName || null,
        vesselRegNumber:
          existingLocked && existingOrder?.vesselRegNumber
            ? existingOrder.vesselRegNumber
            : trip.vesselRegNumber || null,
        captainName: existingLocked && existingOrder?.captainName ? existingOrder.captainName : trip.captainName || null,
        departurePortName:
          existingLocked && existingOrder?.departurePortName
            ? existingOrder.departurePortName
            : trip.departurePortName || null,
        arrivalPortName:
          existingLocked && existingOrder?.arrivalPortName
            ? existingOrder.arrivalPortName
            : trip.arrivalPortName || null,
        scheduledDepartureTime:
          existingLocked && existingOrder?.scheduledDepartureTime
            ? existingOrder.scheduledDepartureTime
            : trip.scheduledDepartureTime || null,
        deptApprovedById:
          existingLocked && existingOrder?.deptApprovedById
            ? existingOrder.deptApprovedById
            : trip.deptApprovedById || null,
        deptApprovedByName:
          existingLocked && existingOrder?.deptApprovedByName
            ? existingOrder.deptApprovedByName
            : trip.deptApprovedByName || null,
        deptApprovedAt:
          existingLocked && existingOrder?.deptApprovedAt
            ? existingOrder.deptApprovedAt
            : trip.deptApprovedAt || null,
        approvedById:
          existingLocked && existingOrder?.approvedById ? existingOrder.approvedById : trip.approvedById || null,
        approvedByName:
          existingLocked && existingOrder?.approvedByName ? existingOrder.approvedByName : trip.approvedByName || null,
        approvedByTitle:
          existingLocked && existingOrder?.approvedByTitle
            ? existingOrder.approvedByTitle
            : trip.approvedByTitle || null,
        approvedAt:
          existingLocked && existingOrder?.approvedAt
            ? existingOrder.approvedAt
            : trip.approvedAt || trip.issuedAt || null,
        issuedAt: existingLocked && existingOrder?.issuedAt ? existingOrder.issuedAt : trip.issuedAt || null,
        sealedAt: existingLocked && existingOrder?.sealedAt ? existingOrder.sealedAt : trip.sealedAt || null,
        sealedByName:
          existingLocked && existingOrder?.sealedByName ? existingOrder.sealedByName : trip.sealedByName || null,
        orderValidUntil:
          existingLocked && existingOrder?.orderValidUntil
            ? existingOrder.orderValidUntil
            : trip.orderValidUntil || null,
        verificationCode:
          existingLocked && existingOrder?.verificationCode
            ? existingOrder.verificationCode
            : trip.verificationCode || null,
        qrPayloadUrl:
          existingLocked && existingOrder?.qrPayloadUrl ? existingOrder.qrPayloadUrl : trip.qrPayloadUrl || null,
        signedPdfFileName:
          existingLocked && existingOrder?.signedPdfFileName
            ? existingOrder.signedPdfFileName
            : trip.issuedPdfName || phase4Pdf?.uploadedPdfName || null,
        signedPdfServerUrl:
          existingLocked && existingOrder?.signedPdfServerUrl
            ? existingOrder.signedPdfServerUrl
            : trip.issuedPdfUrl || phase4Pdf?.uploadedPdfUrl || null,
        signedPdfServerPath:
          existingLocked && existingOrder?.signedPdfServerPath
            ? existingOrder.signedPdfServerPath
            : trip.issuedPdfServerPath || phase4Pdf?.uploadedPdfServerPath || null,
        weatherCheckRecord: trip.weatherCheckRecord || existingOrder?.weatherCheckRecord || null,
        storagePolicy,
        updatedAt: now,
      });
    }

    const manifest = await this.readOrInitManifest(folderName, dirPath);
    manifest.tripNumber = String(trip.tripNumber || folderName);
    manifest.tripId = typeof trip.id === 'string' ? trip.id : manifest.tripId;
    manifest.vesselName = typeof trip.vesselName === 'string' ? trip.vesselName : manifest.vesselName;
    manifest.vesselRegNumber =
      typeof trip.vesselRegNumber === 'string' ? trip.vesselRegNumber : manifest.vesselRegNumber;
    manifest.orderNumber = typeof trip.orderNumber === 'string' ? trip.orderNumber : manifest.orderNumber;
    manifest.status = typeof trip.status === 'string' ? trip.status : manifest.status;
    manifest.updatedAt = now;
    manifest.lastSyncedBy = actorName || actorEmail || manifest.lastSyncedBy;
    (manifest as any).storagePolicy = storagePolicy;

    const manifestPath = resolveConfinedPath(dirPath, 'manifest.json');
    await writeJsonAtomic(manifestPath, manifest);

    return this.getDossierArchiveDetails(folderName);
  }

  /**
   * Lưu tệp giấy tờ hoặc lệnh cấp phép thực tế vào thư mục con `giay-to` hoặc `lenh-cap-phep`
   */
  public async saveDossierFile(
    rawTripNumber: string,
    rawSubFolder: string,
    params: {
      fileName: string;
      contentBase64: string;
      mimeType?: string;
      category?: string;
      categoryName?: string;
      docId?: string;
      note?: string;
      uploadedByName?: string;
      overwriteSameName?: boolean;
    }
  ): Promise<ArchivedFileEntry> {
    const subFolder = sanitizeSubFolder(rawSubFolder);
    const { folderName, dirPath } = await this.ensureDossierFolder(rawTripNumber);

    if (subFolder === 'lenh-cap-phep') {
      const [locked, hasExistingPermit] = await Promise.all([
        this.isIssuedPermitLocked(dirPath),
        this.hasPermitBinaryFiles(dirPath),
      ]);
      if (locked && hasExistingPermit) {
        throw new IssuedPermitLockedError();
      }
    }

    const safeOriginal = sanitizeStoredFileName(params.fileName);
    const { mimeType } = validateUploadExtensionAndMime(safeOriginal, params.mimeType);
    const binaryBuffer = decodeBase64Content(params.contentBase64);

    let storedFileName = safeOriginal;
    if (!params.overwriteSameName) {
      const targetCheckPath = resolveConfinedPath(dirPath, subFolder, storedFileName);
      if (await fileExists(targetCheckPath)) {
        const ext = path.extname(safeOriginal);
        const stem = ext ? safeOriginal.slice(0, safeOriginal.length - ext.length) : safeOriginal;
        const suffix = Date.now().toString().slice(-6);
        storedFileName = `${stem}_${suffix}${ext}`;
      }
    }

    const filePath = resolveConfinedPath(dirPath, subFolder, storedFileName);
    await fs.writeFile(filePath, binaryBuffer);

    const now = new Date().toISOString();
    const downloadUrl = `/api/dossiers/${encodeURIComponent(folderName)}/files/${subFolder}/${encodeURIComponent(storedFileName)}`;
    const relativePath = `${folderName}/${subFolder}/${storedFileName}`;

    const manifest = await this.readOrInitManifest(folderName, dirPath);
    const existingIdx = manifest.files.findIndex(
      (f) => f.subFolder === subFolder && f.storedFileName === storedFileName
    );

    const entry: ArchivedFileEntry = {
      id: params.docId || `SRV-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      subFolder,
      storedFileName,
      originalFileName: path.basename(params.fileName.trim()) || safeOriginal,
      mimeType,
      sizeBytes: binaryBuffer.length,
      relativePath,
      downloadUrl,
      category: params.category,
      categoryName: params.categoryName,
      docId: params.docId,
      note: params.note,
      uploadedAt: now,
      uploadedByName: params.uploadedByName,
    };

    if (existingIdx >= 0) {
      manifest.files[existingIdx] = entry;
    } else {
      manifest.files.unshift(entry);
    }
    manifest.updatedAt = now;

    await writeJsonAtomic(resolveConfinedPath(dirPath, 'manifest.json'), manifest);
    return entry;
  }

  private async findFallbackSourceFile(
    sourceDirPath: string,
    sourceSubFolder: DossierSubFolder,
    safeSourceFileName: string,
    searchOtherDossiers: boolean
  ): Promise<{ filePath: string; storedFileName: string; dirPath: string } | null> {
    const ext = path.extname(safeSourceFileName).toLowerCase();
    const stem = ext ? safeSourceFileName.slice(0, safeSourceFileName.length - ext.length) : safeSourceFileName;
    const altImageExts = ['.jpg', '.jpeg', '.png', '.webp'];
    const candidateNames = [safeSourceFileName];
    if (altImageExts.includes(ext)) {
      for (const altExt of altImageExts) {
        if (altExt !== ext) candidateNames.push(`${stem}${altExt}`);
      }
    }

    const baseStem = stem.replace(/_\d{4,}$/, '');
    const findMatchInSubFolder = async (
      targetDir: string
    ): Promise<{ filePath: string; storedFileName: string; dirPath: string } | null> => {
      for (const candidate of candidateNames) {
        let candidatePath: string;
        try {
          candidatePath = resolveConfinedPath(targetDir, sourceSubFolder, candidate);
        } catch {
          continue;
        }
        if (await fileExists(candidatePath)) {
          return { filePath: candidatePath, storedFileName: candidate, dirPath: targetDir };
        }
      }

      // Khớp theo tiền tố tên tệp gốc (bỏ hậu tố số ngẫu nhiên _937415 ở cuối) nếu tên chính xác không tồn tại
      if (baseStem && baseStem.length >= 6) {
        let subDirPath: string;
        try {
          subDirPath = resolveConfinedPath(targetDir, sourceSubFolder);
        } catch {
          return null;
        }
        const filesInSub = await fs.readdir(subDirPath, { withFileTypes: true }).catch(() => []);
        const allowedExts = altImageExts.includes(ext) ? altImageExts : [ext];
        const lowerBase = baseStem.toLowerCase();
        for (const f of filesInSub) {
          if (!f.isFile()) continue;
          const fExt = path.extname(f.name).toLowerCase();
          if (!allowedExts.includes(fExt)) continue;
          const fStem = fExt ? f.name.slice(0, f.name.length - fExt.length) : f.name;
          const fBase = fStem.replace(/_\d{4,}$/, '').toLowerCase();
          if (fBase === lowerBase) {
            try {
              const matchedPath = resolveConfinedPath(targetDir, sourceSubFolder, f.name);
              return { filePath: matchedPath, storedFileName: f.name, dirPath: targetDir };
            } catch {
              continue;
            }
          }
        }
      }
      return null;
    };

    // 1. Kiểm tra trong cùng thư mục hồ sơ (phần mở rộng ảnh tương đương hoặc tiền tố gốc)
    const localMatch = await findMatchInSubFolder(sourceDirPath);
    if (localMatch) {
      return localMatch;
    }

    if (!searchOtherDossiers) return null;

    // 2. Nếu tệp nguồn không còn ở thư mục hiện tại, tìm bản sao cùng tên/tiền tố trong các thư mục hồ sơ khác trên Server
    const rootEntries = await fs.readdir(this.storageRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of rootEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
      let otherDir: string;
      try {
        otherDir = resolveConfinedPath(this.storageRoot, entry.name);
      } catch {
        continue;
      }
      if (otherDir === sourceDirPath) continue;
      const otherMatch = await findMatchInSubFolder(otherDir);
      if (otherMatch) {
        return otherMatch;
      }
    }

    return null;
  }

  public async readDossierFile(
    rawTripNumber: string,
    rawSubFolder: string,
    rawFileName: string
  ): Promise<{
    buffer: Buffer;
    storedFileName: string;
    originalFileName: string;
    mimeType: string;
    isInlineSafe: boolean;
  } | null> {
    const subFolder = sanitizeSubFolder(rawSubFolder);
    const { dirPath } = this.getDossierDir(rawTripNumber);
    const safeFileName = sanitizeStoredFileName(rawFileName);
    let filePath = resolveConfinedPath(dirPath, subFolder, safeFileName);
    let resolvedFileName = safeFileName;

    if (!(await fileExists(filePath))) {
      const recovered = await this.findFallbackSourceFile(
        dirPath,
        subFolder,
        safeFileName,
        subFolder !== 'lenh-cap-phep'
      );
      if (!recovered) {
        return null;
      }
      filePath = recovered.filePath;
      resolvedFileName = recovered.storedFileName;
    }

    const { mimeType, isInlineSafe } = validateUploadExtensionAndMime(resolvedFileName);
    const buffer = await fs.readFile(filePath);
    const manifest = await readJsonSafe<DossierManifest>(
      resolveConfinedPath(dirPath, 'manifest.json')
    );
    const manifestEntry = manifest?.files.find(
      (f) => f.subFolder === subFolder && f.storedFileName === resolvedFileName
    );

    return {
      buffer,
      storedFileName: resolvedFileName,
      originalFileName: manifestEntry?.originalFileName || resolvedFileName,
      mimeType: manifestEntry?.mimeType || mimeType,
      isInlineSafe,
    };
  }

  /**
   * Sao chép tệp thực tế từ thư mục hồ sơ nguồn sang thư mục hồ sơ đích (tránh trỏ chéo sang thư mục hồ sơ khác).
   */
  public async copyDossierFile(
    rawTargetTripNumber: string,
    params: {
      sourceServerUrl?: string;
      sourceTripNumber?: string;
      sourceSubFolder?: string;
      sourceFileName?: string;
      targetSubFolder?: string;
      fileName?: string;
      category?: string;
      categoryName?: string;
      docId?: string;
      note?: string;
      uploadedByName?: string;
      overwriteSameName?: boolean;
    }
  ): Promise<ArchivedFileEntry | null> {
    let srcTrip = params.sourceTripNumber;
    let srcSub = params.sourceSubFolder;
    let srcFile = params.sourceFileName;

    if (params.sourceServerUrl) {
      const parsed = parseDossierDownloadUrl(params.sourceServerUrl);
      if (!parsed) {
        throw new Error('Đường dẫn tệp nguồn không hợp lệ để sao chép.');
      }
      srcTrip = parsed.tripNumber;
      srcSub = parsed.subFolder;
      srcFile = parsed.fileName;
    }

    if (!srcTrip || !srcSub || !srcFile) {
      throw new Error('Thiếu thông tin tệp nguồn để sao chép sang hồ sơ hiện tại.');
    }

    const sourceSubFolder = sanitizeSubFolder(srcSub);
    const targetSubFolder = sanitizeSubFolder(params.targetSubFolder || sourceSubFolder);
    const { folderName: sourceFolderName, dirPath: initialSourceDirPath } = this.getDossierDir(srcTrip);
    let actualSourceFolderName = sourceFolderName;
    let sourceDirPath = initialSourceDirPath;
    let safeSourceFileName = sanitizeStoredFileName(srcFile);
    let sourceFilePath = resolveConfinedPath(sourceDirPath, sourceSubFolder, safeSourceFileName);

    if (!(await fileExists(sourceFilePath))) {
      const recovered = await this.findFallbackSourceFile(
        sourceDirPath,
        sourceSubFolder,
        safeSourceFileName,
        true
      );
      if (!recovered) {
        return null;
      }
      sourceFilePath = recovered.filePath;
      safeSourceFileName = recovered.storedFileName;
      sourceDirPath = recovered.dirPath;
      actualSourceFolderName = path.basename(recovered.dirPath);
    }

    // Xác minh không vượt ra ngoài storageRoot (chống symlink) và kiểm tra giới hạn dung lượng
    const resolvedRoot = await fs.realpath(this.storageRoot).catch(() => path.resolve(this.storageRoot));
    const realSourcePath = await fs.realpath(sourceFilePath);
    if (!realSourcePath.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Đường dẫn tệp nguồn nằm ngoài phạm vi thư mục lưu trữ cho phép.');
    }
    const sourceStat = await fs.stat(realSourcePath);
    if (!sourceStat.isFile()) {
      return null;
    }
    if (sourceStat.size > MAX_SERVER_UPLOAD_BYTES) {
      throw new Error('Dung lượng tệp nguồn vượt quá giới hạn tối đa 15 MB.');
    }

    const { folderName: targetFolderName, dirPath: targetDirPath } =
      await this.ensureDossierFolder(rawTargetTripNumber);

    if (targetSubFolder === 'lenh-cap-phep') {
      const [locked, hasExistingPermit] = await Promise.all([
        this.isIssuedPermitLocked(targetDirPath),
        this.hasPermitBinaryFiles(targetDirPath),
      ]);
      if (locked && hasExistingPermit) {
        throw new IssuedPermitLockedError();
      }
    }

    const sourceManifest = await readJsonSafe<DossierManifest>(
      resolveConfinedPath(sourceDirPath, 'manifest.json')
    );
    const sourceMeta = sourceManifest?.files.find(
      (f) => f.subFolder === sourceSubFolder && f.storedFileName === safeSourceFileName
    );

    const desiredFileName = sanitizeStoredFileName(
      params.fileName || sourceMeta?.originalFileName || safeSourceFileName
    );
    const { mimeType } = validateUploadExtensionAndMime(desiredFileName);

    // Nếu nguồn và đích thực tế trùng thư mục + trùng tệp thì trả về ngay bản ghi hiện có
    if (
      actualSourceFolderName === targetFolderName &&
      sourceSubFolder === targetSubFolder &&
      safeSourceFileName === desiredFileName
    ) {
      const existingUrl = `/api/dossiers/${encodeURIComponent(targetFolderName)}/files/${targetSubFolder}/${encodeURIComponent(safeSourceFileName)}`;
      return (
        sourceMeta || {
          id: params.docId || `SRV-${Date.now()}`,
          subFolder: targetSubFolder,
          storedFileName: safeSourceFileName,
          originalFileName: desiredFileName,
          mimeType,
          sizeBytes: sourceStat.size,
          relativePath: `${targetFolderName}/${targetSubFolder}/${safeSourceFileName}`,
          downloadUrl: existingUrl,
          category: params.category,
          categoryName: params.categoryName,
          docId: params.docId,
          note: params.note,
          uploadedAt: new Date().toISOString(),
          uploadedByName: params.uploadedByName,
        }
      );
    }

    let storedFileName = desiredFileName;
    if (!params.overwriteSameName) {
      const targetCheckPath = resolveConfinedPath(targetDirPath, targetSubFolder, storedFileName);
      if (await fileExists(targetCheckPath)) {
        const ext = path.extname(desiredFileName);
        const stem = ext ? desiredFileName.slice(0, desiredFileName.length - ext.length) : desiredFileName;
        const suffix = Date.now().toString().slice(-6);
        storedFileName = `${stem}_${suffix}${ext}`;
      }
    }

    const targetFilePath = resolveConfinedPath(targetDirPath, targetSubFolder, storedFileName);
    await fs.copyFile(realSourcePath, targetFilePath);

    const now = new Date().toISOString();
    const downloadUrl = `/api/dossiers/${encodeURIComponent(targetFolderName)}/files/${targetSubFolder}/${encodeURIComponent(storedFileName)}`;
    const relativePath = `${targetFolderName}/${targetSubFolder}/${storedFileName}`;

    const targetManifest = await this.readOrInitManifest(targetFolderName, targetDirPath);
    const existingIdx = targetManifest.files.findIndex(
      (f) => f.subFolder === targetSubFolder && f.storedFileName === storedFileName
    );

    const entry: ArchivedFileEntry = {
      id: params.docId || `SRV-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      subFolder: targetSubFolder,
      storedFileName,
      originalFileName:
        (params.fileName ? path.basename(params.fileName.trim()) : '') ||
        sourceMeta?.originalFileName ||
        storedFileName,
      mimeType: sourceMeta?.mimeType || mimeType,
      sizeBytes: sourceStat.size,
      relativePath,
      downloadUrl,
      category: params.category || sourceMeta?.category,
      categoryName: params.categoryName || sourceMeta?.categoryName,
      docId: params.docId,
      note: params.note || sourceMeta?.note,
      uploadedAt: now,
      uploadedByName: params.uploadedByName || sourceMeta?.uploadedByName,
    };

    if (existingIdx >= 0) {
      targetManifest.files[existingIdx] = entry;
    } else {
      targetManifest.files.unshift(entry);
    }
    targetManifest.updatedAt = now;

    await writeJsonAtomic(resolveConfinedPath(targetDirPath, 'manifest.json'), targetManifest);
    return entry;
  }

  /**
   * Kiểm tra xem một tệp có đang được bất kỳ hồ sơ chuyến nào khác tham chiếu hay không.
   */
  public async findOtherDossiersReferencingFile(
    ownerFolderName: string,
    subFolder: DossierSubFolder,
    storedFileName: string
  ): Promise<string[]> {
    const encodedUrl = `/api/dossiers/${encodeURIComponent(ownerFolderName)}/files/${subFolder}/${encodeURIComponent(storedFileName)}`;
    const plainUrl = `/api/dossiers/${ownerFolderName}/files/${subFolder}/${storedFileName}`;
    const relPath = `${ownerFolderName}/${subFolder}/${storedFileName}`;

    const entries = await fs.readdir(this.storageRoot, { withFileTypes: true }).catch(() => []);
    const referencing: string[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
      if (entry.name === ownerFolderName) continue;
      try {
        const otherDir = resolveConfinedPath(this.storageRoot, entry.name);
        const tripJsonPath = resolveConfinedPath(otherDir, 'ho-so-chuyen.json');
        const rawTrip = await fs.readFile(tripJsonPath, 'utf8').catch(() => '');
        if (!rawTrip) continue;
        if (
          rawTrip.includes(encodedUrl) ||
          rawTrip.includes(plainUrl) ||
          rawTrip.includes(relPath)
        ) {
          referencing.push(entry.name);
        }
      } catch {
        // Bỏ qua thư mục không hợp lệ
      }
    }

    return referencing;
  }

  public async readDossierTripSnapshot(rawTripNumber: string): Promise<Record<string, any> | null> {
    const { dirPath } = this.getDossierDir(rawTripNumber);
    const tripJsonPath = resolveConfinedPath(dirPath, 'ho-so-chuyen.json');
    return readJsonSafe<Record<string, any>>(tripJsonPath);
  }

  public async deleteDossierFile(
    rawTripNumber: string,
    rawSubFolder: string,
    rawFileName: string
  ): Promise<boolean> {
    const subFolder = sanitizeSubFolder(rawSubFolder);
    const { folderName, dirPath } = this.getDossierDir(rawTripNumber);
    if (subFolder === 'lenh-cap-phep' && (await this.isIssuedPermitLocked(dirPath))) {
      throw new IssuedPermitLockedError();
    }
    const safeFileName = sanitizeStoredFileName(rawFileName);
    const filePath = resolveConfinedPath(dirPath, subFolder, safeFileName);

    if (!(await fileExists(filePath))) {
      return false;
    }

    // Bảo vệ tuyệt đối: không xóa tệp nếu đang được hồ sơ khác tham chiếu
    const referencingDossiers = await this.findOtherDossiersReferencingFile(
      folderName,
      subFolder,
      safeFileName
    );
    if (referencingDossiers.length > 0) {
      throw new FileReferencedByOtherDossierError(referencingDossiers);
    }

    await fs.unlink(filePath);
    const manifest = await this.readOrInitManifest(folderName, dirPath);
    manifest.files = manifest.files.filter(
      (f) => !(f.subFolder === subFolder && f.storedFileName === safeFileName)
    );
    manifest.updatedAt = new Date().toISOString();
    await writeJsonAtomic(resolveConfinedPath(dirPath, 'manifest.json'), manifest);
    return true;
  }

  private async collectDiskFiles(
    folderName: string,
    dirPath: string,
    manifest: DossierManifest | null
  ): Promise<ArchivedFileEntry[]> {
    const manifestByKey = new Map<string, ArchivedFileEntry>();
    for (const item of manifest?.files || []) {
      manifestByKey.set(`${item.subFolder}/${item.storedFileName}`, item);
    }

    const result: ArchivedFileEntry[] = [];
    const subFolders: DossierSubFolder[] = ['giay-to', 'lenh-cap-phep'];

    for (const sub of subFolders) {
      const subPath = resolveConfinedPath(dirPath, sub);
      let entries: string[] = [];
      try {
        entries = await fs.readdir(subPath);
      } catch {
        continue;
      }

      for (const name of entries) {
        if (name.endsWith('.json') || name.startsWith('.')) continue;
        const full = resolveConfinedPath(subPath, name);
        const stat = await fs.stat(full).catch(() => null);
        if (!stat || !stat.isFile()) continue;

        const key = `${sub}/${name}`;
        const existingMeta = manifestByKey.get(key);
        const ext = path.extname(name).toLowerCase();
        const fallbackMime = ALLOWED_EXTENSION_MIME[ext] || 'application/octet-stream';

        result.push({
          id: existingMeta?.id || `DISK-${sub}-${name}`,
          subFolder: sub,
          storedFileName: name,
          originalFileName: existingMeta?.originalFileName || name,
          mimeType: existingMeta?.mimeType || fallbackMime,
          sizeBytes: stat.size,
          relativePath: `${folderName}/${sub}/${name}`,
          downloadUrl: `/api/dossiers/${encodeURIComponent(folderName)}/files/${sub}/${encodeURIComponent(name)}`,
          category: existingMeta?.category,
          categoryName: existingMeta?.categoryName,
          docId: existingMeta?.docId,
          note: existingMeta?.note,
          uploadedAt: existingMeta?.uploadedAt || stat.mtime.toISOString(),
          uploadedByName: existingMeta?.uploadedByName,
        });
      }
    }

    result.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
    return result;
  }

  public async getDossierArchiveDetails(rawTripNumber: string): Promise<DossierFolderDetails> {
    const { folderName, dirPath } = this.getDossierDir(rawTripNumber);
    const exists = await fileExists(dirPath);
    if (!exists) {
      return {
        tripNumber: folderName,
        folderName,
        storageRoot: this.storageRoot,
        folderPath: dirPath,
        exists: false,
        manifest: null,
        hasTripJson: false,
        hasIncomingDossierJson: false,
        hasOrderInfoJson: false,
        files: [],
        totalSizeBytes: 0,
      };
    }

    const manifest = await readJsonSafe<DossierManifest>(
      resolveConfinedPath(dirPath, 'manifest.json')
    );
    const hasTripJson = await fileExists(resolveConfinedPath(dirPath, 'ho-so-chuyen.json'));
    const hasIncomingDossierJson = await fileExists(resolveConfinedPath(dirPath, 'ho-so-den.json'));
    const hasOrderInfoJson = await fileExists(
      resolveConfinedPath(dirPath, 'lenh-cap-phep', 'thong-tin-lenh.json')
    );

    const files = await this.collectDiskFiles(folderName, dirPath, manifest);
    let totalSizeBytes = files.reduce((acc, f) => acc + f.sizeBytes, 0);

    for (const jsonRel of [
      ['ho-so-chuyen.json'],
      ['ho-so-den.json'],
      ['manifest.json'],
      ['lenh-cap-phep', 'thong-tin-lenh.json'],
    ]) {
      const p = resolveConfinedPath(dirPath, ...jsonRel);
      const st = await fs.stat(p).catch(() => null);
      if (st?.isFile()) totalSizeBytes += st.size;
    }

    return {
      tripNumber: manifest?.tripNumber || folderName,
      folderName,
      storageRoot: this.storageRoot,
      folderPath: dirPath,
      exists: true,
      manifest,
      hasTripJson,
      hasIncomingDossierJson,
      hasOrderInfoJson,
      files,
      totalSizeBytes,
    };
  }

  public async listAllArchivedDossiers(): Promise<{
    storageRoot: string;
    totalFolders: number;
    totalFiles: number;
    totalSizeBytes: number;
    dossiers: DossierFolderSummary[];
  }> {
    await fs.mkdir(this.storageRoot, { recursive: true });
    const entries = await fs.readdir(this.storageRoot, { withFileTypes: true }).catch(() => []);
    const dossiers: DossierFolderSummary[] = [];
    let totalFiles = 0;
    let totalSizeBytes = 0;

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
      try {
        const details = await this.getDossierArchiveDetails(entry.name);
        if (!details.exists) continue;
        const documentsCount = details.files.filter((f) => f.subFolder === 'giay-to').length;
        const ordersCount = details.files.filter((f) => f.subFolder === 'lenh-cap-phep').length;
        totalFiles += details.files.length;
        totalSizeBytes += details.totalSizeBytes;

        dossiers.push({
          tripNumber: details.tripNumber,
          folderName: details.folderName,
          tripId: details.manifest?.tripId,
          vesselName: details.manifest?.vesselName,
          vesselRegNumber: details.manifest?.vesselRegNumber,
          orderNumber: details.manifest?.orderNumber,
          status: details.manifest?.status,
          filesCount: details.files.length,
          documentsCount,
          ordersCount,
          totalSizeBytes: details.totalSizeBytes,
          updatedAt: details.manifest?.updatedAt || new Date().toISOString(),
        });
      } catch {
        // Bỏ qua thư mục không hợp lệ
      }
    }

    dossiers.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      storageRoot: this.storageRoot,
      totalFolders: dossiers.length,
      totalFiles,
      totalSizeBytes,
      dossiers,
    };
  }
}
