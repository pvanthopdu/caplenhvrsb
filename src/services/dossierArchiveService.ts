/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { IncomingDossier, TripRecord, UploadedDocument } from '../types';
import { sessionManager } from './sessionManager';
import {
  FILE_NOT_FOUND_ON_SERVER_MESSAGE,
  fileStorageService,
} from './fileStorageService';

export type ServerDossierSubFolder = 'giay-to' | 'lenh-cap-phep';

export interface ServerArchivedFile {
  id: string;
  subFolder: ServerDossierSubFolder;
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

export interface ServerDossierManifest {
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
  files: ServerArchivedFile[];
}

export interface ServerDossierDetails {
  tripNumber: string;
  folderName: string;
  storageRoot: string;
  folderPath: string;
  exists: boolean;
  manifest: ServerDossierManifest | null;
  hasTripJson: boolean;
  hasIncomingDossierJson: boolean;
  hasOrderInfoJson: boolean;
  files: ServerArchivedFile[];
  totalSizeBytes: number;
}

export interface ServerDossierSummaryItem {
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

export interface ServerDossiersOverview {
  storageRoot: string;
  totalFolders: number;
  totalFiles: number;
  totalSizeBytes: number;
  dossiers: ServerDossierSummaryItem[];
}

function buildAuthHeaders(isMutation = false): Record<string, string> {
  const headers: Record<string, string> = {
    ...sessionManager.getSessionHeaders(),
  };
  if (isMutation) {
    headers['Content-Type'] = 'application/json';
    headers['X-Requested-With'] = 'XMLHttpRequest';
  }
  return headers;
}

function blobToBase64DataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Không thể chuyển đổi tệp để tải lên máy chủ.'));
      }
    };
    reader.onerror = () => reject(new Error('Lỗi đọc dữ liệu tệp.'));
    reader.readAsDataURL(blob);
  });
}

const pendingSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const dossierArchiveService = {
  /**
   * Liệt kê toàn bộ thư mục hồ sơ (theo mã hồ sơ) đang lưu trên Server
   */
  async listServerDossiers(): Promise<ServerDossiersOverview | null> {
    try {
      const res = await fetch('/api/dossiers', {
        method: 'GET',
        credentials: 'include',
        headers: buildAuthHeaders(false),
      });
      if (res.status === 401) {
        sessionManager.handleUnauthorizedResponse();
        return null;
      }
      if (!res.ok) return null;
      const data = await res.json();
      if (!data?.success) return null;
      return {
        storageRoot: data.storageRoot,
        totalFolders: data.totalFolders,
        totalFiles: data.totalFiles,
        totalSizeBytes: data.totalSizeBytes,
        dossiers: Array.isArray(data.dossiers) ? data.dossiers : [],
      };
    } catch {
      return null;
    }
  },

  /**
   * Lấy thông tin chi tiết thư mục và danh sách tệp của một hồ sơ theo mã hồ sơ
   */
  async getDossierArchive(tripNumber: string): Promise<ServerDossierDetails | null> {
    if (!tripNumber?.trim()) return null;
    try {
      const res = await fetch(`/api/dossiers/${encodeURIComponent(tripNumber.trim())}`, {
        method: 'GET',
        credentials: 'include',
        headers: buildAuthHeaders(false),
      });
      if (res.status === 401) {
        sessionManager.handleUnauthorizedResponse();
        return null;
      }
      if (!res.ok) return null;
      const data = await res.json();
      return data?.success && data?.dossier ? (data.dossier as ServerDossierDetails) : null;
    } catch {
      return null;
    }
  },

  /**
   * Tải tệp dạng DataURL / Base64 vào thư mục con `giay-to` hoặc `lenh-cap-phep` của hồ sơ trên Server
   */
  async uploadDataUrlToDossier(
    tripNumber: string,
    subFolder: ServerDossierSubFolder,
    params: {
      fileName: string;
      dataUrlOrBase64: string;
      mimeType?: string;
      category?: string;
      categoryName?: string;
      docId?: string;
      note?: string;
      uploadedByName?: string;
      overwriteSameName?: boolean;
    }
  ): Promise<ServerArchivedFile> {
    const cleanCode = tripNumber?.trim();
    if (!cleanCode) {
      throw new Error('Thiếu mã hồ sơ để lưu tệp trên Server.');
    }

    const res = await fetch(`/api/dossiers/${encodeURIComponent(cleanCode)}/files`, {
      method: 'POST',
      credentials: 'include',
      headers: buildAuthHeaders(true),
      body: JSON.stringify({
        subFolder,
        fileName: params.fileName,
        contentBase64: params.dataUrlOrBase64,
        mimeType: params.mimeType,
        category: params.category,
        categoryName: params.categoryName,
        docId: params.docId,
        note: params.note,
        uploadedByName: params.uploadedByName,
        overwriteSameName: params.overwriteSameName ?? false,
      }),
    });

    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại để tải tệp lên Server.');
    }

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.success || !data?.file) {
      throw new Error(data?.message || data?.error || 'Không thể lưu tệp vào thư mục hồ sơ trên Server.');
    }
    return data.file as ServerArchivedFile;
  },

  /**
   * Tải File hoặc Blob trực tiếp lên thư mục hồ sơ trên Server
   */
  async uploadBlobToDossier(
    tripNumber: string,
    subFolder: ServerDossierSubFolder,
    fileOrBlob: Blob,
    params: {
      fileName: string;
      mimeType?: string;
      category?: string;
      categoryName?: string;
      docId?: string;
      note?: string;
      uploadedByName?: string;
      overwriteSameName?: boolean;
    }
  ): Promise<ServerArchivedFile> {
    const dataUrl = await blobToBase64DataUrl(fileOrBlob);
    return this.uploadDataUrlToDossier(tripNumber, subFolder, {
      ...params,
      dataUrlOrBase64: dataUrl,
      mimeType: params.mimeType || fileOrBlob.type,
    });
  },

  /**
   * Sao chép tệp dùng lại từ thư mục hồ sơ khác sang thư mục hồ sơ hiện tại trên Server.
   */
  async copyFileToDossier(
    targetTripNumber: string,
    params: {
      sourceServerUrl: string;
      targetSubFolder?: ServerDossierSubFolder;
      fileName?: string;
      category?: string;
      categoryName?: string;
      docId?: string;
      note?: string;
      uploadedByName?: string;
      overwriteSameName?: boolean;
    }
  ): Promise<{ file: ServerArchivedFile | null; notFound?: boolean; error?: string }> {
    const cleanCode = targetTripNumber?.trim();
    if (!cleanCode) {
      return { file: null, error: 'Thiếu mã hồ sơ đích để sao chép tệp trên Server.' };
    }

    const res = await fetch(`/api/dossiers/${encodeURIComponent(cleanCode)}/copy-file`, {
      method: 'POST',
      credentials: 'include',
      headers: buildAuthHeaders(true),
      body: JSON.stringify({
        sourceServerUrl: params.sourceServerUrl,
        targetSubFolder: params.targetSubFolder || 'giay-to',
        fileName: params.fileName,
        category: params.category,
        categoryName: params.categoryName,
        docId: params.docId,
        note: params.note,
        uploadedByName: params.uploadedByName,
        overwriteSameName: params.overwriteSameName ?? false,
      }),
    });

    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    }

    const data = await res.json().catch(() => null);
    if (res.status === 404) {
      // Nếu máy chủ đang chạy bản cũ chưa có route /copy-file -> dự phòng tải tệp nguồn rồi đẩy sang thư mục mới
      if (data?.error === 'API_NOT_FOUND') {
        const fetched = await fileStorageService.resolveFileDataUrlDetailed(
          undefined,
          undefined,
          params.sourceServerUrl
        );
        if (fetched.status === 'OK' && fetched.dataUrl && fetched.dataUrl.startsWith('data:')) {
          const uploaded = await this.uploadDataUrlToDossier(
            cleanCode,
            params.targetSubFolder || 'giay-to',
            {
              fileName: params.fileName || 'giay-to.jpg',
              dataUrlOrBase64: fetched.dataUrl,
              category: params.category,
              categoryName: params.categoryName,
              docId: params.docId,
              note: params.note,
              uploadedByName: params.uploadedByName,
              overwriteSameName: params.overwriteSameName ?? false,
            }
          );
          return { file: uploaded };
        }
      }
      fileStorageService.markServerUrlMissing(params.sourceServerUrl);
      return {
        file: null,
        notFound: true,
        error: data?.message || FILE_NOT_FOUND_ON_SERVER_MESSAGE,
      };
    }

    if (!res.ok || !data?.success || !data?.file) {
      return {
        file: null,
        error: data?.message || data?.error || 'Không thể sao chép tệp sang thư mục hồ sơ hiện tại.',
      };
    }

    fileStorageService.clearMissingServerUrl(data.file.downloadUrl);
    return { file: data.file as ServerArchivedFile };
  },

  /**
   * Kiểm tra xem một serverUrl đã thuộc thư mục hồ sơ hiện tại hay đang trỏ sang hồ sơ khác.
   */
  isServerUrlOwnedByTrip(serverUrl: string | undefined, tripNumber: string): boolean {
    if (!serverUrl || !tripNumber?.trim()) return false;
    const match = serverUrl.trim().match(/^\/api\/dossiers\/([^/?#]+)\/files\//i);
    if (!match) return false;
    try {
      const ownerCode = decodeURIComponent(match[1]).trim();
      const targetCode = tripNumber.trim().replace(/\s+/g, '_');
      return ownerCode === tripNumber.trim() || ownerCode === targetCode;
    } catch {
      return false;
    }
  },

  /**
   * Loại bỏ chuỗi ảnh base64 nội tuyến (`previewUrl`) khi tài liệu đã có đường dẫn máy chủ (`serverUrl`),
   * đảm bảo cơ sở dữ liệu chỉ lưu đường dẫn tệp thay vì dữ liệu nhị phân.
   */
  stripInlinePreviewsForDb(docs: UploadedDocument[]): UploadedDocument[] {
    if (!Array.isArray(docs)) return [];
    return docs.map((doc) => {
      if (doc.previewUrl && doc.previewUrl.startsWith('data:') && doc.serverUrl) {
        const cleaned: UploadedDocument = { ...doc };
        delete cleaned.previewUrl;
        return cleaned;
      }
      return doc;
    });
  },

  /**
   * Đảm bảo mọi giấy tờ đính kèm của hồ sơ đều có tệp vật lý nằm trong chính thư mục `<tripNumber>/giay-to/` trên Server:
   * - Nếu dùng lại từ hồ sơ khác (`serverUrl` thuộc mã hồ sơ khác) -> gọi API copy sang thư mục hiện tại.
   * - Nếu chỉ có bản cục bộ (`storageKey`/`previewUrl`) hoặc tải lên trước đó bị lỗi -> tải lên Server.
   * - Nếu nguồn trả về 404 và không có bản cục bộ -> đánh dấu `MISSING_ON_SERVER` kèm thông báo rõ ràng.
   */
  async ensureTripDocumentsOwnedOnServer(
    tripNumber: string,
    docs: UploadedDocument[],
    actorName?: string
  ): Promise<{
    updatedDocs: UploadedDocument[];
    copiedCount: number;
    uploadedCount: number;
    failedDocs: UploadedDocument[];
    missingOnServerDocs: UploadedDocument[];
  }> {
    const cleanCode = tripNumber?.trim();
    if (!cleanCode || !Array.isArray(docs) || docs.length === 0) {
      return {
        updatedDocs: docs || [],
        copiedCount: 0,
        uploadedCount: 0,
        failedDocs: [],
        missingOnServerDocs: [],
      };
    }

    let copiedCount = 0;
    let uploadedCount = 0;
    const failedDocs: UploadedDocument[] = [];
    const missingOnServerDocs: UploadedDocument[] = [];
    const updatedDocs: UploadedDocument[] = [];

    for (const origDoc of docs) {
      const doc: UploadedDocument = { ...origDoc };
      const hasLocalSource = Boolean(
        doc.storageKey || (doc.previewUrl && doc.previewUrl.startsWith('data:'))
      );

      // 1. Nếu có serverUrl thuộc hồ sơ KHÁC -> sao chép sang thư mục hồ sơ hiện tại
      if (doc.serverUrl && !this.isServerUrlOwnedByTrip(doc.serverUrl, cleanCode)) {
        try {
          const copyRes = await this.copyFileToDossier(cleanCode, {
            sourceServerUrl: doc.serverUrl,
            targetSubFolder: 'giay-to',
            fileName: doc.fileName,
            category: doc.category,
            categoryName: doc.categoryName,
            docId: doc.id,
            note: doc.note,
            uploadedByName: actorName,
            overwriteSameName: true,
          });

          if (copyRes.file) {
            doc.serverUrl = copyRes.file.downloadUrl;
            doc.serverPath = copyRes.file.relativePath;
            doc.serverStoredName = copyRes.file.storedFileName;
            doc.fileSize = `${Math.max(1, Math.round(copyRes.file.sizeBytes / 1024))} KB`;
            doc.serverUploadStatus = 'UPLOADED';
            doc.serverUploadError = undefined;
            if (doc.previewUrl && doc.previewUrl.startsWith('data:')) {
              delete doc.previewUrl;
            }
            copiedCount += 1;
            updatedDocs.push(doc);
            continue;
          }

          if (copyRes.notFound && !hasLocalSource) {
            doc.serverUploadStatus = 'MISSING_ON_SERVER';
            doc.serverUploadError = FILE_NOT_FOUND_ON_SERVER_MESSAGE;
            missingOnServerDocs.push(doc);
            updatedDocs.push(doc);
            continue;
          }

          // Nếu nguồn 404 hoặc lỗi nhưng còn bản cục bộ trong IndexedDB -> đẩy bản cục bộ lên thư mục hiện tại
          if (hasLocalSource) {
            const localData = await fileStorageService.resolveFileDataUrl(
              doc.storageKey,
              doc.previewUrl && doc.previewUrl.startsWith('data:') ? doc.previewUrl : undefined
            );
            if (localData && localData.startsWith('data:')) {
              const saved = await this.uploadDataUrlToDossier(cleanCode, 'giay-to', {
                fileName: doc.fileName || `${doc.id}.pdf`,
                dataUrlOrBase64: localData,
                mimeType: doc.mimeType,
                category: doc.category,
                categoryName: doc.categoryName,
                docId: doc.id,
                note: doc.note,
                uploadedByName: actorName,
                overwriteSameName: true,
              });
              doc.serverUrl = saved.downloadUrl;
              doc.serverPath = saved.relativePath;
              doc.serverStoredName = saved.storedFileName;
              doc.fileSize = `${Math.max(1, Math.round(saved.sizeBytes / 1024))} KB`;
              doc.serverUploadStatus = 'UPLOADED';
              doc.serverUploadError = undefined;
              if (doc.previewUrl && doc.previewUrl.startsWith('data:')) {
                delete doc.previewUrl;
              }
              fileStorageService.clearMissingServerUrl(saved.downloadUrl);
              uploadedCount += 1;
              updatedDocs.push(doc);
              continue;
            }
          }

          doc.serverUploadStatus = copyRes.notFound ? 'MISSING_ON_SERVER' : 'FAILED';
          doc.serverUploadError =
            copyRes.error || 'Không thể sao chép tệp sang thư mục hồ sơ hiện tại.';
          if (copyRes.notFound) {
            missingOnServerDocs.push(doc);
          } else {
            failedDocs.push(doc);
          }
          updatedDocs.push(doc);
          continue;
        } catch (err: any) {
          doc.serverUploadStatus = 'FAILED';
          doc.serverUploadError =
            err?.message || 'Không thể sao chép tệp sang thư mục hồ sơ hiện tại.';
          failedDocs.push(doc);
          updatedDocs.push(doc);
          continue;
        }
      }

      // 2. Nếu serverUrl thuộc chính hồ sơ hiện tại nhưng đã được phát hiện là 404
      if (doc.serverUrl && fileStorageService.isServerUrlKnownMissing(doc.serverUrl)) {
        if (!hasLocalSource) {
          doc.serverUploadStatus = 'MISSING_ON_SERVER';
          doc.serverUploadError = FILE_NOT_FOUND_ON_SERVER_MESSAGE;
          missingOnServerDocs.push(doc);
          updatedDocs.push(doc);
          continue;
        }
        // Thử phục hồi từ bản cục bộ lên lại Server
        doc.serverUrl = undefined;
      }

      // 3. Nếu chưa có serverUrl (tệp mới tải cục bộ hoặc lượt upload trước bị lỗi)
      if (!doc.serverUrl && hasLocalSource) {
        try {
          const localData = await fileStorageService.resolveFileDataUrl(
            doc.storageKey,
            doc.previewUrl && doc.previewUrl.startsWith('data:') ? doc.previewUrl : undefined
          );
          if (!localData || !localData.startsWith('data:')) {
            doc.serverUploadStatus = 'FAILED';
            doc.serverUploadError =
              'Không đọc được tệp cục bộ để lưu lên máy chủ. Vui lòng chọn và tải lại tệp.';
            failedDocs.push(doc);
            updatedDocs.push(doc);
            continue;
          }
          const saved = await this.uploadDataUrlToDossier(cleanCode, 'giay-to', {
            fileName: doc.fileName || `${doc.id}.pdf`,
            dataUrlOrBase64: localData,
            mimeType: doc.mimeType,
            category: doc.category,
            categoryName: doc.categoryName,
            docId: doc.id,
            note: doc.note,
            uploadedByName: actorName,
            overwriteSameName: true,
          });
          doc.serverUrl = saved.downloadUrl;
          doc.serverPath = saved.relativePath;
          doc.serverStoredName = saved.storedFileName;
          doc.fileSize = `${Math.max(1, Math.round(saved.sizeBytes / 1024))} KB`;
          doc.serverUploadStatus = 'UPLOADED';
          doc.serverUploadError = undefined;
          if (doc.previewUrl && doc.previewUrl.startsWith('data:')) {
            delete doc.previewUrl;
          }
          fileStorageService.clearMissingServerUrl(saved.downloadUrl);
          uploadedCount += 1;
          updatedDocs.push(doc);
          continue;
        } catch (err: any) {
          doc.serverUploadStatus = 'FAILED';
          doc.serverUploadError =
            err?.message || 'Lưu tệp lên máy chủ thất bại. Vui lòng tải lại tệp.';
          failedDocs.push(doc);
          updatedDocs.push(doc);
          continue;
        }
      }

      if (doc.serverUploadStatus === 'FAILED') {
        failedDocs.push(doc);
      } else if (doc.serverUploadStatus === 'MISSING_ON_SERVER') {
        missingOnServerDocs.push(doc);
      }

      if (doc.previewUrl && doc.previewUrl.startsWith('data:') && doc.serverUrl) {
        delete doc.previewUrl;
      }

      updatedDocs.push(doc);
    }

    return {
      updatedDocs,
      copiedCount,
      uploadedCount,
      failedDocs,
      missingOnServerDocs,
    };
  },

  /**
   * Đồng bộ dữ liệu hồ sơ chuyến + các giấy tờ đã lưu cục bộ / dùng lại từ hồ sơ khác vào `<root>/<mã_hồ_sơ>/`
   */
  async syncTripToServer(
    trip: TripRecord,
    options?: {
      incomingDossier?: IncomingDossier | null;
      actorName?: string;
      syncPendingAttachments?: boolean;
    }
  ): Promise<{ dossier: ServerDossierDetails | null; uploadedCount: number; copiedCount: number }> {
    const cleanCode = trip.tripNumber?.trim();
    if (!cleanCode) {
      return { dossier: null, uploadedCount: 0, copiedCount: 0 };
    }

    let uploadedCount = 0;
    let copiedCount = 0;

    if (options?.syncPendingAttachments !== false && Array.isArray(trip.uploadedDocuments)) {
      const owned = await this.ensureTripDocumentsOwnedOnServer(
        cleanCode,
        trip.uploadedDocuments,
        options?.actorName
      );
      trip.uploadedDocuments = owned.updatedDocs;
      uploadedCount = owned.uploadedCount;
      copiedCount = owned.copiedCount;
    }

    const res = await fetch(`/api/dossiers/${encodeURIComponent(cleanCode)}/sync`, {
      method: 'POST',
      credentials: 'include',
      headers: buildAuthHeaders(true),
      body: JSON.stringify({
        trip,
        incomingDossier: options?.incomingDossier ?? null,
        actorName: options?.actorName,
      }),
    });

    if (res.status === 401) {
      return { dossier: null, uploadedCount, copiedCount };
    }

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.success) {
      throw new Error(data?.message || data?.error || 'Không thể đồng bộ hồ sơ lên Server.');
    }

    return {
      dossier: (data.dossier as ServerDossierDetails) || null,
      uploadedCount,
      copiedCount,
    };
  },

  /**
   * Tự động lưu trọn bộ hồ sơ & Giấy phép vào Server theo quy định lưu trữ (5 năm)
   * khi hồ sơ được duyệt dự thảo hoặc phát hành Giấy phép lên ứng dụng.
   */
  async archiveApprovedOrIssuedTrip(
    trip: TripRecord,
    options: {
      stage: 'DRAFT_APPROVED' | 'PERMIT_ISSUED';
      vessel?: import('../types').Vessel;
      incomingDossier?: IncomingDossier | null;
      actorName?: string;
      uploadedPermitFile?: File | null;
    }
  ): Promise<{
    success: boolean;
    folderPath?: string;
    permitPdfUrl?: string;
    permitPdfName?: string;
    permitPdfServerPath?: string;
    permitPdfBlob?: Blob;
    filesCount?: number;
    error?: string;
  }> {
    const cleanCode = trip.tripNumber?.trim();
    if (!cleanCode) {
      return { success: false, error: 'Thiếu mã hồ sơ để lưu trữ lên Server.' };
    }

    try {
      const { buildOrderWordDocument, buildPermitArchivePdfBlob } = await import(
        '../utils/exportUtils'
      );

      let permitPdfUrl = trip.issuedPdfUrl;
      let permitPdfName = trip.issuedPdfName;
      let permitPdfServerPath = trip.issuedPdfServerPath;
      let permitPdfBlob: Blob | undefined = options.uploadedPermitFile || undefined;

      // 1. Lưu bản Word (.docx) chính thức của dự thảo / giấy phép vào thư mục lenh-cap-phep/
      const wordDoc = await buildOrderWordDocument(trip, options.vessel);
      const wordFileName =
        options.stage === 'PERMIT_ISSUED' && trip.orderNumber
          ? `Giay_Phep_Roi_Cang_${trip.orderNumber.replace(/[\/\\\s]+/g, '_')}.docx`
          : `Du_Thao_Giay_Phep_${cleanCode}.docx`;

      await this.uploadBlobToDossier(cleanCode, 'lenh-cap-phep', wordDoc.blob, {
        fileName: wordFileName,
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        category: options.stage === 'PERMIT_ISSUED' ? 'ISSUED_ORDER_DOC' : 'DRAFT_ORDER_DOC',
        categoryName:
          options.stage === 'PERMIT_ISSUED'
            ? 'Giấy phép rời cảng (Word .docx lưu trữ)'
            : 'Dự thảo Giấy phép đã duyệt (Word .docx)',
        note:
          options.stage === 'PERMIT_ISSUED'
            ? `Tự động lưu trữ khi phát hành Giấy phép số ${trip.orderNumber || cleanCode}`
            : `Tự động lưu trữ khi duyệt dự thảo hồ sơ ${cleanCode}`,
        uploadedByName: options.actorName,
        overwriteSameName: true,
      });

      // 2. Khi phát hành Giấy phép: đảm bảo có tệp PDF thực tế được lưu trong lenh-cap-phep/ trên Server
      if (options.stage === 'PERMIT_ISSUED') {
        const alreadyOnServer = Boolean(
          permitPdfServerPath && permitPdfUrl && permitPdfUrl.startsWith('/api/dossiers/')
        );

        if (options.uploadedPermitFile && !alreadyOnServer) {
          const uploadedPdf = await this.uploadBlobToDossier(
            cleanCode,
            'lenh-cap-phep',
            options.uploadedPermitFile,
            {
              fileName: options.uploadedPermitFile.name,
              mimeType: options.uploadedPermitFile.type || 'application/pdf',
              category: 'ISSUED_ORDER_PDF',
              categoryName: 'Giấy phép rời cảng PDF đã ký số trên Office',
              note: `Tự động lưu trữ bản PDF phát hành số ${trip.orderNumber || cleanCode}`,
              uploadedByName: options.actorName,
              overwriteSameName: true,
            }
          );
          permitPdfUrl = uploadedPdf.downloadUrl;
          permitPdfName = uploadedPdf.originalFileName;
          permitPdfServerPath = uploadedPdf.relativePath;
        } else if (!alreadyOnServer) {
          const generatedPdf = buildPermitArchivePdfBlob(trip, options.vessel);
          permitPdfBlob = generatedPdf.blob;
          const uploadedPdf = await this.uploadBlobToDossier(
            cleanCode,
            'lenh-cap-phep',
            generatedPdf.blob,
            {
              fileName: generatedPdf.fileName,
              mimeType: 'application/pdf',
              category: 'ISSUED_ORDER_PDF',
              categoryName: 'Giấy phép rời cảng (PDF lưu trữ điện tử)',
              note: `Tự động khởi tạo & lưu trữ PDF khi phát hành Giấy phép số ${trip.orderNumber || cleanCode}`,
              uploadedByName: options.actorName,
              overwriteSameName: true,
            }
          );
          permitPdfUrl = uploadedPdf.downloadUrl;
          permitPdfName = uploadedPdf.originalFileName;
          permitPdfServerPath = uploadedPdf.relativePath;
        }
      }

      // 3. Đồng bộ đầy đủ giấy tờ đính kèm (giay-to/) + JSON hồ sơ + thong-tin-lenh.json + manifest.json
      const tripToSync: TripRecord = {
        ...trip,
        issuedPdfUrl: permitPdfUrl,
        issuedPdfName: permitPdfName,
        issuedPdfServerPath: permitPdfServerPath,
      };
      const synced = await this.syncTripToServer(tripToSync, {
        incomingDossier: options.incomingDossier ?? null,
        actorName: options.actorName,
        syncPendingAttachments: true,
      });

      return {
        success: Boolean(synced.dossier),
        folderPath: synced.dossier
          ? `${synced.dossier.folderName}/lenh-cap-phep/`
          : `${cleanCode}/lenh-cap-phep/`,
        permitPdfUrl,
        permitPdfName,
        permitPdfServerPath,
        permitPdfBlob,
        filesCount: synced.dossier?.files.length,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Không thể tự động lưu hồ sơ lên Server.',
      };
    }
  },

  /**
   * Đồng bộ nền không chặn giao diện mỗi khi hồ sơ chuyến thay đổi trạng thái/dữ liệu
   */
  queueTripSync(trip: TripRecord, incomingDossier?: IncomingDossier | null, actorName?: string): void {
    const cleanCode = trip?.tripNumber?.trim();
    if (!cleanCode || typeof window === 'undefined') return;
    // Chỉ đồng bộ nền nếu đã có phiên đăng nhập phía máy chủ hoặc cookie phiên
    const hasToken = Object.keys(sessionManager.getSessionHeaders()).length > 0;
    if (!hasToken) {
      // Vẫn thử nếu có cookie phiên (trường hợp cùng origin), nhưng debounced nhẹ
    }

    const existingTimer = pendingSyncTimers.get(cleanCode);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const snapshotTrip: TripRecord = JSON.parse(JSON.stringify(trip));
    const snapshotIncoming = incomingDossier ? JSON.parse(JSON.stringify(incomingDossier)) : null;

    const timer = setTimeout(() => {
      pendingSyncTimers.delete(cleanCode);
      void this.syncTripToServer(snapshotTrip, {
        incomingDossier: snapshotIncoming,
        actorName,
        syncPendingAttachments: true,
      }).catch(() => {
        // Bỏ qua lỗi đồng bộ nền để không gián đoạn thao tác ngoại tuyến
      });
    }, 450);

    pendingSyncTimers.set(cleanCode, timer);
  },

  /**
   * Xóa một tệp đã lưu trong thư mục hồ sơ trên Server (trả về chi tiết nếu tệp đang được hồ sơ khác sử dụng).
   */
  async deleteDossierFileDetailed(
    tripNumber: string,
    subFolder: ServerDossierSubFolder,
    storedFileName: string
  ): Promise<{ success: boolean; error?: string; code?: string }> {
    const res = await fetch(
      `/api/dossiers/${encodeURIComponent(tripNumber)}/files/${subFolder}/${encodeURIComponent(storedFileName)}`,
      {
        method: 'DELETE',
        credentials: 'include',
        headers: buildAuthHeaders(true),
      }
    );
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      return { success: false, error: 'Phiên đăng nhập đã hết hạn.' };
    }
    const data = await res.json().catch(() => null);
    if (res.ok && data?.success) {
      return { success: true };
    }
    return {
      success: false,
      code: data?.error,
      error: data?.message || data?.error || 'Không thể xóa tệp trên Server.',
    };
  },

  /**
   * Xóa một tệp đã lưu trong thư mục hồ sơ trên Server
   */
  async deleteDossierFile(
    tripNumber: string,
    subFolder: ServerDossierSubFolder,
    storedFileName: string
  ): Promise<boolean> {
    const res = await this.deleteDossierFileDetailed(tripNumber, subFolder, storedFileName);
    return res.success;
  },

  /**
   * Tải tệp từ Server kèm header xác thực phiên để xem trước hoặc tải về máy
   */
  async fetchServerFileAsDataUrl(serverUrl: string): Promise<string | null> {
    if (!serverUrl) return null;
    try {
      const res = await fetch(serverUrl, {
        method: 'GET',
        credentials: 'include',
        headers: buildAuthHeaders(false),
      });
      if (res.status === 401) {
        sessionManager.handleUnauthorizedResponse();
        return null;
      }
      if (!res.ok) return null;
      const blob = await res.blob();
      return await blobToBase64DataUrl(blob);
    } catch {
      return null;
    }
  },

  /**
   * Tải về máy trực tiếp một tệp được lưu trên Server (gửi kèm session header)
   */
  async downloadServerFile(serverUrl: string, fileName: string): Promise<boolean> {
    try {
      const res = await fetch(serverUrl, {
        method: 'GET',
        credentials: 'include',
        headers: buildAuthHeaders(false),
      });
      if (res.status === 401) {
        sessionManager.handleUnauthorizedResponse();
        return false;
      }
      if (!res.ok) return false;
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = fileName || 'ho-so-vrsb';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
      return true;
    } catch {
      return false;
    }
  },
};
