/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Dịch vụ lưu trữ tệp PDF và Hình ảnh chứng chỉ / hồ sơ tàu bằng IndexedDB + bộ nhớ đệm.
 * Giúp lưu trữ các tệp PDF/Ảnh dung lượng lớn (tối đa 15MB) mà không làm đầy hạn mức 5MB của LocalStorage.
 */

const DB_NAME = 'vrsb_files_db';
const DB_VERSION = 1;
const STORE_NAME = 'documents';
const INLINE_PREVIEW_LIMIT_BYTES = 105_000; // ~78KB ảnh JPEG xem trước đồng bộ an toàn qua Firestore & đa thiết bị
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15MB

export interface StoredFileResult {
  storageKey: string;
  fileName: string;
  fileType: 'PDF' | 'IMAGE';
  mimeType: string;
  fileSize: string;
  uploadedAt: string;
  previewUrl?: string;
  optimizedDataUrl: string;
  optimizedSizeBytes: number;
  originalFileSize?: string;
  wasEnhanced?: boolean;
}

const memoryFileCache = new Map<string, string>();
let cachedDbPromise: Promise<IDBDatabase | null> | null = null;

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (cachedDbPromise) {
    return cachedDbPromise;
  }
  cachedDbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          cachedDbPromise = null;
        };
        db.onversionchange = () => {
          db.close();
          cachedDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        cachedDbPromise = null;
        resolve(null);
      };
    } catch {
      cachedDbPromise = null;
      resolve(null);
    }
  });
  return cachedDbPromise;
}

async function putInIndexedDB(key: string, dataUrl: string): Promise<void> {
  memoryFileCache.set(key, dataUrl);
  const db = await openDatabase();
  if (!db) return;
  await new Promise<void>((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(dataUrl, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        const err = tx.error;
        if (err && err.name === 'QuotaExceededError') {
          reject(new Error('Bộ nhớ tệp đính kèm (IndexedDB) trên trình duyệt đã đầy. Vui lòng xóa bớt hồ sơ cũ hoặc giải phóng dung lượng trình duyệt.'));
          return;
        }
        resolve();
      };
    } catch {
      resolve();
    }
  });
}

async function getFromIndexedDB(key: string): Promise<string | null> {
  if (memoryFileCache.has(key)) {
    return memoryFileCache.get(key) || null;
  }
  const db = await openDatabase();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => {
        const val = typeof req.result === 'string' ? req.result : null;
        if (val) memoryFileCache.set(key, val);
        resolve(val);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Không thể đọc nội dung tệp tải lên.'));
      }
    };
    reader.onerror = () => reject(new Error('Lỗi đọc tệp từ thiết bị.'));
    reader.readAsDataURL(file);
  });
}

function normalizeOptimizedImageFileName(originalName: string, mimeType: string): string {
  const clean = (originalName || 'giay-to.jpg').trim();
  if (mimeType !== 'image/jpeg') return clean;
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx <= 0) return `${clean}.jpg`;
  const base = clean.slice(0, dotIdx);
  return `${base}.jpg`;
}

/**
 * Làm rõ ảnh giấy tờ trực tiếp trên dữ liệu điểm ảnh (Canvas):
 * 1. Kéo giãn tương phản thích ứng nhẹ (auto-levels 1%–99% theo độ sáng, pha 48% với ảnh gốc)
 *    giúp ảnh chụp thiếu sáng / hơi mờ trở nên sáng chữ, nền giấy sạch mà không cháy dấu đỏ.
 * 2. Lọc làm nét Unsharp Mask 3x3 (cường độ 0.42) giúp nét chữ tiếng Việt, số bằng, con dấu sắc rõ.
 */
function enhanceDocumentCanvasClarity(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const imageData = ctx.getImageData(0, 0, width, height);
  const src = imageData.data;
  const pixelCount = width * height;
  if (pixelCount <= 0) return;

  // Bước 1: Tính histogram độ sáng để chuẩn hóa tương phản nhẹ cho giấy tờ
  const hist = new Uint32Array(256);
  for (let i = 0; i < src.length; i += 4) {
    const lum = Math.round(0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2]);
    hist[lum] += 1;
  }

  const lowThreshold = Math.floor(pixelCount * 0.01);
  const highThreshold = Math.floor(pixelCount * 0.99);
  let low = 0;
  let acc = 0;
  for (let v = 0; v < 256; v += 1) {
    acc += hist[v];
    if (acc >= lowThreshold) {
      low = v;
      break;
    }
  }
  let high = 255;
  acc = 0;
  for (let v = 255; v >= 0; v -= 1) {
    acc += hist[v];
    if (acc >= pixelCount - highThreshold) {
      high = v;
      break;
    }
  }

  const contrastAdjusted = new Uint8ClampedArray(src.length);
  const range = high - low;
  const shouldStretch = range >= 24 && range < 238;
  const blend = 0.48; // Pha trộn nhẹ để giữ màu con dấu đỏ tự nhiên

  if (shouldStretch) {
    const scale = 255 / range;
    for (let i = 0; i < src.length; i += 4) {
      const rStretched = Math.max(0, Math.min(255, (src[i] - low) * scale));
      const gStretched = Math.max(0, Math.min(255, (src[i + 1] - low) * scale));
      const bStretched = Math.max(0, Math.min(255, (src[i + 2] - low) * scale));
      contrastAdjusted[i] = Math.round(src[i] * (1 - blend) + rStretched * blend);
      contrastAdjusted[i + 1] = Math.round(src[i + 1] * (1 - blend) + gStretched * blend);
      contrastAdjusted[i + 2] = Math.round(src[i + 2] * (1 - blend) + bStretched * blend);
      contrastAdjusted[i + 3] = 255;
    }
  } else {
    contrastAdjusted.set(src);
  }

  // Bước 2: Lọc làm nét 3x3 (Unsharp Mask nhẹ) làm rõ chữ và đường nét giấy tờ
  const out = imageData.data;
  const amount = 0.42;
  const rowStride = width * 4;

  out.set(contrastAdjusted);
  for (let y = 1; y < height - 1; y += 1) {
    const rowOffset = y * rowStride;
    for (let x = 1; x < width - 1; x += 1) {
      const idx = rowOffset + x * 4;
      for (let c = 0; c < 3; c += 1) {
        const center = contrastAdjusted[idx + c];
        const neighborsAvg =
          (contrastAdjusted[idx - 4 + c] +
            contrastAdjusted[idx + 4 + c] +
            contrastAdjusted[idx - rowStride + c] +
            contrastAdjusted[idx + rowStride + c]) *
          0.25;
        const sharpened = center + amount * (center - neighborsAvg);
        out[idx + c] = sharpened < 0 ? 0 : sharpened > 255 ? 255 : Math.round(sharpened);
      }
      out[idx + 3] = 255;
    }
  }

  ctx.putImageData(imageData, 0, 0);
}

/**
 * Làm rõ ảnh và nén ảnh tối ưu trước khi lưu trữ trên Server:
 * - Giới hạn cạnh dài tối đa 1600px (đủ rõ để đọc chữ tiếng Việt, con dấu, AI OCR)
 * - Tự động cân chỉnh tương phản + làm nét chữ (Unsharp Mask)
 * - Nén JPEG thích ứng hướng tới dung lượng tối ưu (<= 380KB cho ảnh thông thường)
 */
async function enhanceAndCompressDocumentImage(
  file: File
): Promise<{
  dataUrl: string;
  mimeType: string;
  sizeBytes: number;
  fileName: string;
  wasEnhanced: boolean;
}> {
  const originalDataUrl = await readFileAsDataUrl(file);
  if (typeof document === 'undefined') {
    return {
      dataUrl: originalDataUrl,
      mimeType: file.type || 'image/jpeg',
      sizeBytes: file.size,
      fileName: file.name,
      wasEnhanced: false,
    };
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const maxDim = 1600;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.max(1, Math.round(width * ratio));
          height = Math.max(1, Math.round(height * ratio));
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          resolve({
            dataUrl: originalDataUrl,
            mimeType: file.type || 'image/jpeg',
            sizeBytes: file.size,
            fileName: file.name,
            wasEnhanced: false,
          });
          return;
        }

        // Nền trắng để xử lý mượt ảnh PNG trong suốt
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, width, height);

        // Làm rõ ảnh (tương phản nhẹ + làm nét chữ)
        enhanceDocumentCanvasClarity(ctx, width, height);

        // Nén JPEG thích ứng nhiều mức để dung lượng tối ưu nhưng vẫn rõ chữ
        const targetOptimalBytes = 380 * 1024;
        const qualities = [0.82, 0.74, 0.66];
        let bestUrl = canvas.toDataURL('image/jpeg', qualities[0]);
        let bestBytes = Math.round(((bestUrl.length - bestUrl.indexOf(',') - 1) * 3) / 4);

        for (let i = 1; i < qualities.length && bestBytes > targetOptimalBytes; i += 1) {
          const candidateUrl = canvas.toDataURL('image/jpeg', qualities[i]);
          const candidateBytes = Math.round(
            ((candidateUrl.length - candidateUrl.indexOf(',') - 1) * 3) / 4
          );
          bestUrl = candidateUrl;
          bestBytes = candidateBytes;
        }

        resolve({
          dataUrl: bestUrl,
          mimeType: 'image/jpeg',
          sizeBytes: bestBytes,
          fileName: normalizeOptimizedImageFileName(file.name, 'image/jpeg'),
          wasEnhanced: true,
        });
      } catch {
        resolve({
          dataUrl: originalDataUrl,
          mimeType: file.type || 'image/jpeg',
          sizeBytes: file.size,
          fileName: file.name,
          wasEnhanced: false,
        });
      }
    };
    img.onerror = () =>
      resolve({
        dataUrl: originalDataUrl,
        mimeType: file.type || 'image/jpeg',
        sizeBytes: file.size,
        fileName: file.name,
        wasEnhanced: false,
      });
    img.src = originalDataUrl;
  });
}

/**
 * Tạo bản ảnh JPEG xem trước rõ nét nhưng đủ gọn (<= maxChars) để đồng bộ an toàn qua Firestore
 * giúp cán bộ Ban QL Cảng / Sở Xây dựng ở thiết bị hoặc trình duyệt khác luôn xem được ảnh biên lai / giấy tờ.
 */
async function createSyncableImagePreview(
  dataUrl: string,
  maxChars = INLINE_PREVIEW_LIMIT_BYTES
): Promise<string | undefined> {
  if (!dataUrl.startsWith('data:image/')) return undefined;
  if (dataUrl.length <= maxChars) return dataUrl;
  if (typeof document === 'undefined') return undefined;

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const steps: Array<[number, number]> = [
          [1080, 0.72],
          [900, 0.62],
          [760, 0.54],
          [640, 0.46],
          [520, 0.4],
        ];
        for (const [maxDim, quality] of steps) {
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            const ratio = Math.min(maxDim / width, maxDim / height);
            width = Math.max(1, Math.round(width * ratio));
            height = Math.max(1, Math.round(height * ratio));
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) continue;
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          const candidate = canvas.toDataURL('image/jpeg', quality);
          if (candidate.length <= maxChars) {
            resolve(candidate);
            return;
          }
        }
        resolve(undefined);
      } catch {
        resolve(undefined);
      }
    };
    img.onerror = () => resolve(undefined);
    img.src = dataUrl;
  });
}

export function formatReadableFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB';
  const kb = Math.max(1, Math.round(bytes / 1024));
  if (kb >= 1024) {
    return `${(kb / 1024).toFixed(1)} MB`;
  }
  return `${kb} KB`;
}

export function formatViUploadTimestamp(date = new Date()): string {
  return `${date.toLocaleDateString('vi-VN')} ${date.toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
  })}`;
}

export const FILE_NOT_FOUND_ON_SERVER_MESSAGE =
  'Tệp không còn trên máy chủ – vui lòng tải lại';

export interface ResolvedFileDataResult {
  dataUrl: string | null;
  status: 'OK' | 'NOT_FOUND_ON_SERVER' | 'NOT_FOUND';
  errorMessage?: string;
}

const MISSING_URLS_SESSION_KEY = 'vrsb_missing_server_urls_v1';

const loadMissingServerUrls = (): Set<string> => {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = sessionStorage.getItem(MISSING_URLS_SESSION_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return new Set(parsed.filter((item): item is string => typeof item === 'string'));
        }
      }
    }
  } catch {
    // ignore storage read errors
  }
  return new Set<string>();
};

const missingServerUrls = loadMissingServerUrls();

const persistMissingServerUrls = (): void => {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const items = Array.from(missingServerUrls).slice(-100);
      sessionStorage.setItem(MISSING_URLS_SESSION_KEY, JSON.stringify(items));
    }
  } catch {
    // ignore storage write errors
  }
};

export const fileStorageService = {
  isServerUrlKnownMissing(serverUrl?: string): boolean {
    if (!serverUrl) return false;
    return missingServerUrls.has(serverUrl);
  },

  markServerUrlMissing(serverUrl?: string): void {
    if (serverUrl && !missingServerUrls.has(serverUrl)) {
      missingServerUrls.add(serverUrl);
      persistMissingServerUrls();
    }
  },

  clearMissingServerUrl(serverUrl?: string): void {
    if (serverUrl && missingServerUrls.delete(serverUrl)) {
      persistMissingServerUrls();
    }
  },

  /**
   * Kiểm tra nhanh sự tồn tại vật lý của tệp trên máy chủ bằng HEAD request.
   * Trả về 'NOT_FOUND' và đánh dấu cache 404 nếu máy chủ trả về 404/410.
   */
  async checkServerFileExists(serverUrl?: string): Promise<'OK' | 'NOT_FOUND' | 'UNKNOWN'> {
    if (!serverUrl || !serverUrl.startsWith('/api/dossiers/')) return 'UNKNOWN';
    if (missingServerUrls.has(serverUrl)) return 'NOT_FOUND';
    try {
      const { sessionManager } = await import('./sessionManager');
      const res = await fetch(serverUrl, {
        method: 'HEAD',
        credentials: 'include',
        headers: sessionManager.getSessionHeaders(),
      });
      if (res.ok) {
        this.clearMissingServerUrl(serverUrl);
        return 'OK';
      }
      if (res.status === 404 || res.status === 410) {
        this.markServerUrlMissing(serverUrl);
        return 'NOT_FOUND';
      }
      return 'UNKNOWN';
    } catch {
      return 'UNKNOWN';
    }
  },

  async cacheFileInIndexedDB(key: string, dataUrl: string): Promise<void> {
    if (!key || !dataUrl) return;
    await putInIndexedDB(key, dataUrl);
  },

  async readCachedFileFromIndexedDB(key: string): Promise<string | null> {
    if (!key) return null;
    return getFromIndexedDB(key);
  },

  /**
   * Làm rõ ảnh và nén ảnh tối ưu cho bất kỳ tệp ảnh giấy tờ nào (không ghi IndexedDB).
   */
  async optimizeDocumentImageFile(file: File): Promise<{
    dataUrl: string;
    mimeType: string;
    sizeBytes: number;
    fileName: string;
    wasEnhanced: boolean;
    originalSizeBytes: number;
  }> {
    const processed = await enhanceAndCompressDocumentImage(file);
    return {
      ...processed,
      originalSizeBytes: file.size,
    };
  },

  /**
   * Kiểm tra, làm rõ ảnh + nén ảnh tối ưu (nếu là ảnh) và lưu bản đệm vào IndexedDB.
   * Không còn nhúng chuỗi ảnh base64 vào previewUrl để cơ sở dữ liệu chỉ lưu đường dẫn Server.
   */
  async saveUploadedFile(file: File, keyPrefix = 'doc'): Promise<StoredFileResult> {
    if (!file) {
      throw new Error('Vui lòng chọn một tệp hợp lệ.');
    }

    const lowerName = file.name.toLowerCase();
    const isPdf = file.type === 'application/pdf' || lowerName.endsWith('.pdf');
    const isImage =
      file.type.startsWith('image/') ||
      /\.(jpg|jpeg|png|webp|gif|bmp)$/i.test(lowerName);

    if (!isPdf && !isImage) {
      throw new Error('Chỉ hỗ trợ định dạng tệp PDF hoặc ảnh (.pdf, .jpg, .jpeg, .png, .webp).');
    }

    if (file.size > MAX_UPLOAD_BYTES) {
      throw new Error('Dung lượng tệp vượt quá giới hạn tối đa 15MB.');
    }

    let finalDataUrl: string;
    let finalMimeType: string;
    let finalSizeBytes: number;
    let finalFileName = file.name;
    let wasEnhanced = false;

    if (isPdf) {
      finalDataUrl = await readFileAsDataUrl(file);
      finalMimeType = 'application/pdf';
      finalSizeBytes = file.size;
    } else {
      const processed = await enhanceAndCompressDocumentImage(file);
      finalDataUrl = processed.dataUrl;
      finalMimeType = processed.mimeType;
      finalSizeBytes = processed.sizeBytes;
      finalFileName = processed.fileName;
      wasEnhanced = processed.wasEnhanced;
    }

    const storageKey = `${keyPrefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await putInIndexedDB(storageKey, finalDataUrl);

    return {
      storageKey,
      fileName: finalFileName,
      fileType: isPdf ? 'PDF' : 'IMAGE',
      mimeType: finalMimeType,
      fileSize: formatReadableFileSize(finalSizeBytes),
      uploadedAt: formatViUploadTimestamp(),
      previewUrl: undefined,
      optimizedDataUrl: finalDataUrl,
      optimizedSizeBytes: finalSizeBytes,
      originalFileSize: formatReadableFileSize(file.size),
      wasEnhanced,
    };
  },

  /**
   * Nạp nội dung Data URL kèm trạng thái chi tiết (phân biệt rõ 404 không còn trên máy chủ).
   */
  async resolveFileDataUrlDetailed(
    storageKey?: string,
    inlinePreviewUrl?: string,
    serverUrl?: string
  ): Promise<ResolvedFileDataResult> {
    if (storageKey) {
      const stored = await getFromIndexedDB(storageKey);
      if (stored) {
        return { dataUrl: stored, status: 'OK' };
      }
    }

    const targetServerUrl =
      serverUrl ||
      (inlinePreviewUrl && inlinePreviewUrl.startsWith('/api/dossiers/') ? inlinePreviewUrl : undefined);

    let serverReturned404 = false;

    if (targetServerUrl) {
      if (missingServerUrls.has(targetServerUrl)) {
        serverReturned404 = true;
      } else {
        try {
          const { sessionManager } = await import('./sessionManager');
          const res = await fetch(targetServerUrl, {
            method: 'GET',
            credentials: 'include',
            headers: sessionManager.getSessionHeaders(),
          });
          if (res.ok) {
            const blob = await res.blob();
            return { dataUrl: await readFileAsDataUrl(blob), status: 'OK' };
          }
          if (res.status === 404 || res.status === 410) {
            missingServerUrls.add(targetServerUrl);
            persistMissingServerUrls();
            serverReturned404 = true;
          }
        } catch {
          // ignore network error and fall back to inline preview
        }
      }
    }

    if (inlinePreviewUrl) {
      if (
        inlinePreviewUrl.startsWith('data:') ||
        inlinePreviewUrl.startsWith('blob:') ||
        (inlinePreviewUrl.startsWith('http') && !inlinePreviewUrl.includes('/api/dossiers/'))
      ) {
        return { dataUrl: inlinePreviewUrl, status: 'OK' };
      }
    }

    if (serverReturned404) {
      return {
        dataUrl: null,
        status: 'NOT_FOUND_ON_SERVER',
        errorMessage: FILE_NOT_FOUND_ON_SERVER_MESSAGE,
      };
    }

    return { dataUrl: null, status: 'NOT_FOUND' };
  },

  /**
   * Nạp nội dung Data URL từ cache / IndexedDB, tải bản gốc có xác thực từ Server hoặc dùng ảnh xem trước inline.
   */
  async resolveFileDataUrl(
    storageKey?: string,
    inlinePreviewUrl?: string,
    serverUrl?: string
  ): Promise<string | null> {
    const detailed = await this.resolveFileDataUrlDetailed(
      storageKey,
      inlinePreviewUrl,
      serverUrl
    );
    return detailed.dataUrl;
  },

  /**
   * Chuyển Data URL sang Blob URL an toàn để nhúng PDF vào <iframe> trên Chrome/Edge/Safari.
   */
  dataUrlToBlobUrl(dataUrl: string): string | null {
    try {
      if (dataUrl.startsWith('blob:') || dataUrl.startsWith('http')) {
        return dataUrl;
      }
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx === -1) return null;
      const header = dataUrl.slice(0, commaIdx);
      const base64 = dataUrl.slice(commaIdx + 1);
      const mimeMatch = header.match(/data:([^;]+);/i);
      const mime = mimeMatch ? mimeMatch[1] : 'application/pdf';
      const binary = atob(base64);
      const len = binary.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: mime });
      return URL.createObjectURL(blob);
    } catch {
      return null;
    }
  },

  triggerDownload(url: string, fileName: string): void {
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName || 'chung-chi-vrsb';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  },

  /**
   * Thống kê số lượng và dung lượng tệp PDF/Ảnh đang lưu trong IndexedDB
   */
  async getStoredFilesStats(): Promise<{ count: number; totalBytes: number; readableSize: string }> {
    const db = await openDatabase();
    if (!db) {
      let memBytes = 0;
      memoryFileCache.forEach((v) => {
        memBytes += v.length;
      });
      return {
        count: memoryFileCache.size,
        totalBytes: memBytes,
        readableSize: formatReadableFileSize(memBytes),
      };
    }

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          const items = Array.isArray(req.result) ? req.result : [];
          let totalBytes = 0;
          for (const item of items) {
            if (typeof item === 'string') {
              // Data URL base64 length ~ 4/3 binary bytes
              totalBytes += Math.round((item.length * 3) / 4);
            }
          }
          resolve({
            count: items.length,
            totalBytes,
            readableSize: formatReadableFileSize(totalBytes),
          });
        };
        req.onerror = () => resolve({ count: 0, totalBytes: 0, readableSize: '0 KB' });
      } catch {
        resolve({ count: 0, totalBytes: 0, readableSize: '0 KB' });
      }
    });
  },
};

