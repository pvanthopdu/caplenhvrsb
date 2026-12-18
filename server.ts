/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import compression from 'compression';
import fs from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  SESSION_EXPIRED_MESSAGE,
  SessionStore,
  clearSessionCookie,
  extractSessionTokenFromRequest,
  setSessionCookie,
  verifyFirebaseIdToken,
} from './server/sessionService.ts';
import {
  DossierStorageService,
  FileReferencedByOtherDossierError,
  IssuedPermitLockedError,
  resolveDossierStorageRoot,
} from './server/dossierStorageService.ts';
import {
  EmailNotificationService,
  sanitizeRoleDirectoryEntries,
} from './server/emailNotificationService.ts';
import type {
  EmailRecipientDirectoryEntry,
  ServerEmailNotificationConfig,
} from './server/emailNotificationService.ts';
import { SystemBackupService } from './server/systemBackupService.ts';
import type { BackupScope } from './server/systemBackupService.ts';
import {
  compareCrewCertificateName,
  compareVesselDocumentIdentity,
  normalizeExtractedIsoDate,
} from './src/utils/certificateNameMatch.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '.env') });
dotenv.config();

const SUPER_ADMIN_EMAILS = new Set([
  'hanh.atgtqn@gmail.com',
  'pvantho@gmail.com',
]);

function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  message: string;
}) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (now >= entry.resetAt) {
        hits.delete(key);
      }
    }
  }, Math.max(options.windowMs, 60_000));
  cleanupTimer.unref();

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const clientKey = req.ip || req.socket.remoteAddress || 'unknown';
    const current = hits.get(clientKey);

    if (!current || now >= current.resetAt) {
      hits.set(clientKey, { count: 1, resetAt: now + options.windowMs });
      return next();
    }

    current.count += 1;
    if (current.count > options.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        error: 'RATE_LIMITED',
        message: options.message,
      });
    }

    return next();
  };
}

function resolveFirebaseConfig(): { projectId: string; firestoreDatabaseId: string } {
  let projectId = process.env.FIREBASE_PROJECT_ID || '';
  let firestoreDatabaseId = process.env.FIRESTORE_DATABASE_ID || '';
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'firebase-applet-config.json'), 'utf8');
    const parsed = JSON.parse(raw) as { projectId?: string; firestoreDatabaseId?: string };
    if (!projectId && parsed.projectId) projectId = parsed.projectId;
    if (!firestoreDatabaseId && parsed.firestoreDatabaseId) {
      firestoreDatabaseId = parsed.firestoreDatabaseId;
    }
  } catch {
    // Fallback below
  }
  return {
    projectId: projectId || 'caplenh-vrsb',
    firestoreDatabaseId: firestoreDatabaseId || '(default)',
  };
}

const { projectId: FIREBASE_PROJECT_ID, firestoreDatabaseId: FIRESTORE_DATABASE_ID } =
  resolveFirebaseConfig();

const EXTRA_ADMIN_EMAILS = new Set(
  String(process.env.ADMIN_EMAILS || '')
    .split(/[,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

function isConfiguredAdminEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  return SUPER_ADMIN_EMAILS.has(normalized) || EXTRA_ADMIN_EMAILS.has(normalized);
}

function decodeFirestoreRestValue(val: unknown): unknown {
  if (!val || typeof val !== 'object') return undefined;
  const v = val as Record<string, unknown>;
  if ('nullValue' in v) return null;
  if (typeof v.stringValue === 'string') return v.stringValue;
  if (typeof v.booleanValue === 'boolean') return v.booleanValue;
  if (typeof v.integerValue === 'string' || typeof v.integerValue === 'number') {
    const n = Number(v.integerValue);
    return Number.isFinite(n) ? n : 0;
  }
  if (typeof v.doubleValue === 'number') return v.doubleValue;
  if (typeof v.timestampValue === 'string') return v.timestampValue;
  if (v.arrayValue && typeof v.arrayValue === 'object') {
    const arr = (v.arrayValue as { values?: unknown[] }).values;
    return Array.isArray(arr) ? arr.map((item) => decodeFirestoreRestValue(item)) : [];
  }
  if (v.mapValue && typeof v.mapValue === 'object') {
    const fields = (v.mapValue as { fields?: Record<string, unknown> }).fields;
    if (!fields || typeof fields !== 'object') return {};
    const out: Record<string, unknown> = {};
    for (const [k, fv] of Object.entries(fields)) {
      out[k] = decodeFirestoreRestValue(fv);
    }
    return out;
  }
  return undefined;
}

// Khởi tạo Gemini client trên Server-side
const apiKey = (process.env.GEMINI_API_KEY || '').trim();
const ai = apiKey
  ? new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    })
  : null;

export interface CreateAppOptions {
  sessionStore?: SessionStore;
  verifyIdTokenFn?: typeof verifyFirebaseIdToken;
  enableStaticAndVite?: boolean;
  dossierStorageDir?: string;
  httpServer?: http.Server;
  deferViteInit?: boolean;
}

export async function createApp(options: CreateAppOptions = {}) {
  const app = express();
  const sessionStore = options.sessionStore ?? new SessionStore();
  const verifyToken = options.verifyIdTokenFn ?? verifyFirebaseIdToken;
  const dossierStorage = new DossierStorageService(options.dossierStorageDir);
  const systemBackupService = new SystemBackupService(options.dossierStorageDir);
  const resolvedStorageRoot = resolveDossierStorageRoot(options.dossierStorageDir);
  const systemConfigDir = path.join(resolvedStorageRoot, '_system_config');
  const emailNotificationService = new EmailNotificationService(systemConfigDir);

  let firestoreEmailRoutingCache: {
    expiresAt: number;
    remoteConfig?: Partial<ServerEmailNotificationConfig>;
    remoteDirectory: EmailRecipientDirectoryEntry[];
  } | null = null;

  const verifiedUserRoleCache = new Map<
    string,
    { role: string; status: string; expiresAt: number }
  >();

  const syncAuthenticatedUserIntoEmailDirectory = async (
    uid: string,
    email: string,
    idToken: string
  ): Promise<void> => {
    if (!uid || !email || !idToken || !FIREBASE_PROJECT_ID || !FIRESTORE_DATABASE_ID) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const docUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
        FIREBASE_PROJECT_ID
      )}/databases/${encodeURIComponent(FIRESTORE_DATABASE_ID)}/documents/users/${encodeURIComponent(
        uid
      )}`;
      const fsRes = await fetch(docUrl, {
        headers: { Authorization: `Bearer ${idToken}` },
        signal: controller.signal,
      });
      if (!fsRes.ok) return;
      const docJson = (await fsRes.json()) as { fields?: Record<string, unknown> };
      const fields = docJson?.fields || {};
      const roleVal = String(decodeFirestoreRestValue(fields.role) || '').trim();
      const statusVal = String(decodeFirestoreRestValue(fields.status) || 'ACTIVE').trim();
      if (!roleVal) return;
      verifiedUserRoleCache.set(uid, {
        role: roleVal,
        status: statusVal,
        expiresAt: Date.now() + 5 * 60_000,
      });
      const decodedPortIds = decodeFirestoreRestValue(fields.assignedPortIds);
      emailNotificationService.upsertRoleDirectoryAccount({
        email,
        role: roleVal,
        status: statusVal,
        assignedPortId: String(decodeFirestoreRestValue(fields.assignedPortId) || ''),
        assignedPortIds: Array.isArray(decodedPortIds)
          ? decodedPortIds.map((v) => String(v || ''))
          : undefined,
        fullName: String(decodeFirestoreRestValue(fields.fullName) || ''),
        department: String(decodeFirestoreRestValue(fields.department) || ''),
        notes: String(decodeFirestoreRestValue(fields.notes) || ''),
      });
    } catch {
      // Không chặn đăng nhập nếu đồng bộ danh bạ email ngầm gặp lỗi mạng
    } finally {
      clearTimeout(timer);
    }
  };

  const fetchFirestoreEmailRoutingOverlay = async (
    callerUid: string,
    firebaseIdToken: string
  ): Promise<{
    remoteConfig?: Partial<ServerEmailNotificationConfig>;
    remoteDirectory: EmailRecipientDirectoryEntry[];
  }> => {
    if (firestoreEmailRoutingCache && firestoreEmailRoutingCache.expiresAt > Date.now()) {
      return {
        remoteConfig: firestoreEmailRoutingCache.remoteConfig,
        remoteDirectory: firestoreEmailRoutingCache.remoteDirectory,
      };
    }

    if (!callerUid || !firebaseIdToken || !FIREBASE_PROJECT_ID || !FIRESTORE_DATABASE_ID) {
      return { remoteDirectory: [] };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const verified = await verifyToken(firebaseIdToken, FIREBASE_PROJECT_ID);
      if (verified.uid !== callerUid) {
        return { remoteDirectory: [] };
      }

      const configUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
        FIREBASE_PROJECT_ID
      )}/databases/${encodeURIComponent(FIRESTORE_DATABASE_ID)}/documents/shared_state/config`;
      const fsRes = await fetch(configUrl, {
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
        signal: controller.signal,
      });
      if (!fsRes.ok) {
        return { remoteDirectory: [] };
      }

      const docJson = (await fsRes.json()) as { fields?: Record<string, unknown> };
      const decodedData = decodeFirestoreRestValue(docJson?.fields?.data) as
        | Record<string, unknown>
        | undefined;
      const adminConfigRaw =
        decodedData && typeof decodedData.adminConfig === 'object' && decodedData.adminConfig
          ? (decodedData.adminConfig as Record<string, unknown>)
          : undefined;

      if (!adminConfigRaw) {
        return { remoteDirectory: [] };
      }

      const remoteDirectory = sanitizeRoleDirectoryEntries(
        adminConfigRaw.roleNotificationDirectory
      );
      const remoteConfig: Partial<ServerEmailNotificationConfig> = {
        enabled: adminConfigRaw.emailNotificationsEnabled !== false,
        portDirectorEmails:
          typeof adminConfigRaw.portDirectorEmails === 'string'
            ? adminConfigRaw.portDirectorEmails
            : '',
        deptHeadEmails:
          typeof adminConfigRaw.deptHeadEmails === 'string'
            ? adminConfigRaw.deptHeadEmails
            : undefined,
        nextStageExtraEmails:
          typeof adminConfigRaw.nextStageExtraEmails === 'string'
            ? adminConfigRaw.nextStageExtraEmails
            : '',
      };

      // Nếu máy chủ mới khởi động lại (Cloud Run cold-start) hoặc có bản cập nhật mới từ Firestore -> lưu bản cục bộ
      if (remoteDirectory.length > 0 && emailNotificationService.readRoleDirectory().entries.length === 0) {
        try {
          emailNotificationService.saveRoleDirectory(remoteDirectory, verified.email || 'firestore-sync');
        } catch {
          // bỏ qua nếu không ghi được đĩa cục bộ
        }
      }

      // Chỉ cache 60 giây khi đã có danh bạ vai trò; nếu danh bạ còn trống chỉ cache ngắn 3 giây để nhận ngay ngay sau khi Admin đồng bộ
      firestoreEmailRoutingCache = {
        expiresAt: Date.now() + (remoteDirectory.length > 0 ? 60_000 : 3_000),
        remoteConfig,
        remoteDirectory,
      };
      return { remoteConfig, remoteDirectory };
    } catch {
      return { remoteDirectory: [] };
    } finally {
      clearTimeout(timer);
    }
  };

  // Bộ hẹn giờ kiểm tra sao lưu định kỳ tự động trên Server (mỗi 15 phút)
  if (options.enableStaticAndVite !== false) {
    const backupScheduleTimer = setInterval(() => {
      void systemBackupService.maybeRunScheduledBackup();
    }, 15 * 60 * 1000);
    backupScheduleTimer.unref();
  }

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(
    compression({
      threshold: 1024,
      filter: (req, res) => {
        if (req.path === '/api/ai/chat-stream') return false;
        return compression.filter(req, res);
      },
    })
  );
  app.use(express.json({ limit: '25mb' }));
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(self)');
    next();
  });

  const authRateLimiter = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    maxRequests: 40,
    message: 'Quá nhiều yêu cầu xác thực trong thời gian ngắn. Vui lòng thử lại sau ít phút.',
  });
  const aiRateLimiter = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    maxRequests: 60,
    message: 'Hệ thống AI đang nhận quá nhiều yêu cầu. Vui lòng thử lại sau ít phút.',
  });
  const adminConfigRateLimiter = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    maxRequests: 20,
    message: 'Quá nhiều yêu cầu cập nhật cấu hình quản trị. Vui lòng thử lại sau.',
  });
  const emailDispatchRateLimiter = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    maxRequests: 30,
    message: 'Hệ thống thông báo email đang xử lý quá nhiều yêu cầu. Vui lòng thử lại sau.',
  });
  const dutyShiftRateLimiter = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    maxRequests: 60,
    message: 'Quá nhiều yêu cầu cập nhật lịch ca trực. Vui lòng thử lại sau ít phút.',
  });
  const adminBackupRateLimiter = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    maxRequests: 30,
    message: 'Quá nhiều yêu cầu sao lưu/khôi phục trong thời gian ngắn. Vui lòng thử lại sau ít phút.',
  });

  // Health check endpoint (không gia hạn session)
  app.get('/api/health', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      status: 'ok',
      environment: process.env.NODE_ENV || 'development',
      hasApiKey: Boolean(apiKey),
      activeSessions: sessionStore.getActiveSessionCount(),
      uptimeSeconds: Math.floor(process.uptime()),
      storageReady: true,
      timestamp: new Date().toISOString(),
    });
  });

  // =========================================================================
  // XÁC THỰC & QUẢN LÝ PHIÊN ĐĂNG NHẬP PHÍA MÁY CHỦ (30 PHÚT KHÔNG HOẠT ĐỘNG)
  // =========================================================================

  app.use('/api/auth', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Khởi tạo phiên mới từ Firebase ID Token sau khi đăng nhập Gmail thành công
  app.post('/api/auth/session', authRateLimiter, async (req: Request, res: Response) => {
    try {
      const authHeader = req.headers.authorization;
      const bearerToken =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : '';
      const bodyToken = typeof req.body?.idToken === 'string' ? req.body.idToken.trim() : '';
      const idToken = bearerToken || bodyToken;

      if (!idToken) {
        return res.status(401).json({
          authenticated: false,
          error: 'MISSING_TOKEN',
          message: 'Thiếu mã xác thực tài khoản Gmail.',
        });
      }

      const verified = await verifyToken(idToken, FIREBASE_PROJECT_ID);

      // Thu hồi phiên cũ nếu trình duyệt gửi kèm phiên cũ
      const existingToken = extractSessionTokenFromRequest(req);
      if (existingToken) {
        sessionStore.revokeSession(existingToken);
      }

      const { record, cookieValue } = sessionStore.createSession(verified.uid, verified.email);
      setSessionCookie(req, res, cookieValue, sessionStore.getIdleTimeoutMs());

      // Tự động cập nhật vai trò/email tài khoản đang đăng nhập vào danh bạ định tuyến email của máy chủ
      void syncAuthenticatedUserIntoEmailDirectory(verified.uid, verified.email, idToken);

      return res.json({
        authenticated: true,
        uid: record.uid,
        email: record.email,
        sessionToken: cookieValue,
        idleTimeoutMs: sessionStore.getIdleTimeoutMs(),
        lastActivityAt: record.lastActivityAt,
        expiresAt: record.expiresAt,
        serverTime: record.createdAt,
      });
    } catch (err: any) {
      console.error('[Auth] POST /api/auth/session failed:', err?.message || err);
      clearSessionCookie(req, res);
      return res.status(401).json({
        authenticated: false,
        error: 'INVALID_FIREBASE_TOKEN',
        message: err?.message || 'Không thể xác thực phiên đăng nhập Gmail.',
      });
    }
  });

  // Kiểm tra trạng thái phiên thụ động (tải trang, kiểm tra ngầm - KHÔNG gia hạn phiên)
  app.get('/api/auth/session', (req: Request, res: Response) => {
    const tokenValue = extractSessionTokenFromRequest(req);
    const validation = sessionStore.validateSession(tokenValue);

    if (!validation.valid) {
      if (tokenValue) {
        clearSessionCookie(req, res);
      }
      return res.status(200).json({
        authenticated: false,
        reason: validation.reason,
        message:
          validation.reason === 'EXPIRED'
            ? SESSION_EXPIRED_MESSAGE
            : 'Phiên đăng nhập chưa được thiết lập hoặc đã kết thúc.',
        serverTime: validation.serverTime,
      });
    }

    return res.json({
      authenticated: true,
      uid: validation.session.uid,
      email: validation.session.email,
      idleTimeoutMs: sessionStore.getIdleTimeoutMs(),
      lastActivityAt: validation.session.lastActivityAt,
      expiresAt: validation.session.expiresAt,
      remainingMs: validation.remainingMs,
      serverTime: validation.serverTime,
    });
  });

  // Ghi nhận tương tác thực tế của người dùng để đặt lại bộ đếm 30 phút
  app.post('/api/auth/session/activity', (req: Request, res: Response) => {
    if (req.body?.userInitiated !== true) {
      return res.status(400).json({
        authenticated: false,
        error: 'BACKGROUND_NOT_ALLOWED',
        message: 'Chỉ tương tác trực tiếp của người dùng mới được gia hạn phiên.',
      });
    }

    const tokenValue = extractSessionTokenFromRequest(req);
    const touched = sessionStore.touchSession(tokenValue);

    if (!touched.valid) {
      if (tokenValue) {
        clearSessionCookie(req, res);
      }
      return res.status(401).json({
        authenticated: false,
        reason: touched.reason,
        message:
          touched.reason === 'EXPIRED'
            ? SESSION_EXPIRED_MESSAGE
            : 'Phiên đăng nhập đã hết hạn hoặc không hợp lệ.',
        serverTime: touched.serverTime,
      });
    }

    if (tokenValue) {
      setSessionCookie(req, res, tokenValue, sessionStore.getIdleTimeoutMs());
    }

    return res.json({
      authenticated: true,
      uid: touched.session.uid,
      email: touched.session.email,
      idleTimeoutMs: sessionStore.getIdleTimeoutMs(),
      lastActivityAt: touched.session.lastActivityAt,
      expiresAt: touched.session.expiresAt,
      remainingMs: touched.remainingMs,
      serverTime: touched.serverTime,
    });
  });

  // Đăng xuất chủ động hoặc thu hồi phiên ngay lập tức ở phía máy chủ
  app.post('/api/auth/session/logout', (req: Request, res: Response) => {
    const tokenValue = extractSessionTokenFromRequest(req);
    if (tokenValue) {
      sessionStore.revokeSession(tokenValue);
    }
    clearSessionCookie(req, res);
    return res.json({ success: true });
  });

  // Middleware bắt buộc kiểm tra phiên còn hiệu lực trước khi gọi bất kỳ API nghiệp vụ/AI nào
  const requireActiveSession = (req: Request, res: Response, next: NextFunction) => {
    const tokenValue = extractSessionTokenFromRequest(req);
    const validation = sessionStore.validateSession(tokenValue);

    if (!validation.valid) {
      if (tokenValue) {
        clearSessionCookie(req, res);
      }
      return res.status(401).json({
        success: false,
        error: validation.reason === 'EXPIRED' ? 'SESSION_EXPIRED' : 'UNAUTHORIZED',
        reason: validation.reason,
        message:
          validation.reason === 'EXPIRED'
            ? SESSION_EXPIRED_MESSAGE
            : 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn. Vui lòng đăng nhập lại.',
      });
    }

    (req as any).authSession = validation.session;
    next();
  };

  const requireMutationCsrfCheck = (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      return next();
    }
    const hasSessionHeader =
      typeof req.headers['x-session-token'] === 'string' && req.headers['x-session-token'].trim().length > 0;
    const hasRequestedWith = req.headers['x-requested-with'] === 'XMLHttpRequest';
    if (hasSessionHeader || hasRequestedWith) {
      return next();
    }
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const forwardedHost =
      typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'] : '';
    const hostHeader = forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host : '');
    if (originHeader && hostHeader) {
      try {
        const originHost = new URL(originHeader).host;
        if (originHost === hostHeader) {
          return next();
        }
      } catch {
        // invalid origin header
      }
    }
    return res.status(403).json({
      success: false,
      error: 'CSRF_VALIDATION_FAILED',
      message: 'Yêu cầu thay đổi dữ liệu thiếu thông tin xác thực nguồn gốc hợp lệ.',
    });
  };

  app.use('/api/ai', requireActiveSession, requireMutationCsrfCheck, aiRateLimiter);

  // 1. Endpoint rà soát bất thường hồ sơ (Cross-check 3 biểu mẫu)
  app.post('/api/ai/anomalies', async (req: Request, res: Response) => {
    try {
      const { tripData } = req.body || {};
      if (!tripData || typeof tripData !== 'object') {
        return res.status(400).json({ error: 'Thiếu dữ liệu chuyến đi (tripData)' });
      }
      const serializedTrip = JSON.stringify(tripData, null, 2);
      if (serializedTrip.length > 150_000) {
        return res.status(400).json({ error: 'Dữ liệu chuyến đi vượt quá giới hạn phân tích cho phép.' });
      }

      if (!ai) {
        return res.json({
          success: false,
          fallback: true,
          message: 'Không tìm thấy GEMINI_API_KEY trên máy chủ, sử dụng phân tích nghiệp vụ',
        });
      }

      const prompt = [
        'Bạn là chuyên gia an toàn hàng hải đường thủy nội địa Việt Nam. Hãy rà soát bất thường giữa các biểu mẫu hồ sơ cấp lệnh VR-SB (tuyến Đảo Lớn - Đảo Bé, Lý Sơn) dựa trên dữ liệu sau:',
        serializedTrip,
        '',
        'Hãy so sánh:',
        '1. Số người ở Bản khai chung và số dòng trong Danh sách hành khách.',
        '2. Sức chở hành khách và khối lượng hàng hóa so với trọng tải (tối đa 4.25 tấn hàng, tối đa 10-50 khách tùy phương tiện).',
        '3. Đội ngũ thuyền viên, năm sinh hành khách có vô lý (năm sinh > 2026 hoặc < 1920) không.',
        '4. Thời gian khởi hành có bất thường không (ngoài giờ ban ngày 05:00 - 18:00).',
        '',
        'Trả về duy nhất định dạng JSON thuần túy theo schema sau:',
        '{',
        '  "hasAnomalies": boolean,',
        '  "score": number,',
        '  "anomalies": [',
        '    {',
        '      "type": "DISCREPANCY" | "TIMING" | "OVERLOAD" | "CREW" | "PASSENGER",',
        '      "severity": "HIGH" | "MEDIUM" | "LOW",',
        '      "title": "Tiêu đề tiếng Việt ngắn gọn",',
        '      "description": "Mô tả chi tiết",',
        '      "suggestion": "Đề xuất cách sửa"',
        '    }',
        '  ],',
        '  "overallComment": "Nhận xét tổng quát"',
        '}',
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
        },
      });

      const responseText = response.text || '';
      try {
        const parsed = JSON.parse(responseText);
        return res.json({ success: true, data: parsed });
      } catch (parseError) {
        console.warn('Lỗi phân tích JSON từ phản hồi của Gemini:', parseError);
        return res.json({ success: false, fallback: true });
      }
    } catch (err: any) {
      console.error('Lỗi khi gọi Gemini API trên máy chủ (/api/ai/anomalies):', err?.message || err);
      return res.status(500).json({ success: false, error: 'Không thể xử lý yêu cầu phân tích hồ sơ lúc này.' });
    }
  });

  // 2. Endpoint tư vấn thủ tục cho Thuyền trưởng
  app.post('/api/ai/guidance', async (req: Request, res: Response) => {
    try {
      const rawQuestion = typeof req.body?.userQuestion === 'string' ? req.body.userQuestion.trim() : '';
      const currentStepContext =
        req.body?.currentStepContext && typeof req.body.currentStepContext === 'object'
          ? req.body.currentStepContext
          : {};
      if (!rawQuestion) {
        return res.status(400).json({ error: 'Thiếu câu hỏi của người dùng' });
      }
      const userQuestion = rawQuestion.slice(0, 2000);

      if (!ai) {
        return res.json({
          success: false,
          fallback: true,
          message: 'Không tìm thấy GEMINI_API_KEY trên máy chủ',
        });
      }

      const stepIndex = Number.isFinite(Number(currentStepContext.stepIndex))
        ? Number(currentStepContext.stepIndex)
        : 1;
      const stepName = String(currentStepContext.stepName || 'Khai hồ sơ').slice(0, 120);
      const rejectionReason = currentStepContext.rejectionReason
        ? String(currentStepContext.rejectionReason).slice(0, 500)
        : '';

      const prompt = [
        'Bạn là trợ lý nghiệp vụ an toàn giao thông đường thủy nội địa thuộc Sở Xây dựng tỉnh Quảng Ngãi, hỗ trợ thuyền trưởng khai hồ sơ điện tử cấp lệnh vào/rời bến VR-SB tuyến Đảo Lớn - Đảo Bé.',
        'Ngữ cảnh hiện tại của thuyền trưởng:',
        `- Đang ở bước ${stepIndex}: "${stepName}"`,
        rejectionReason ? `- Hồ sơ bị trả lại với lý do: "${rejectionReason}"` : '',
        '',
        `Câu hỏi của thuyền trưởng: "${userQuestion}"`,
        '',
        'Yêu cầu trả lời:',
        '- Dùng tiếng Việt ngắn gọn, dễ hiểu, thân thiện, rõ ràng (vì nhiều thuyền trưởng lớn tuổi).',
        '- Nêu rõ bước cần bấm vào và trường cần điền hoặc sửa.',
        '- Luôn kèm lời nhắc: "(Do AI gợi ý - người khai/cán bộ chịu trách nhiệm xác nhận)".',
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
      });

      return res.json({ success: true, text: response.text || '' });
    } catch (err: any) {
      console.error('Lỗi khi gọi Gemini API (/api/ai/guidance):', err?.message || err);
      return res.status(500).json({ success: false, error: 'Không thể tạo gợi ý hướng dẫn lúc này.' });
    }
  });

  // 3. Endpoint tóm tắt thời tiết và khuyến nghị an toàn
  app.post('/api/ai/weather', async (req: Request, res: Response) => {
    try {
      const { weatherData } = req.body || {};
      if (!weatherData) {
        return res.status(400).json({ error: 'Thiếu dữ liệu thời tiết' });
      }
      const serializedWeather =
        typeof weatherData === 'string' ? weatherData : JSON.stringify(weatherData, null, 2);
      if (serializedWeather.length > 50_000) {
        return res.status(400).json({ error: 'Dữ liệu thời tiết vượt quá kích thước cho phép.' });
      }

      if (!ai) {
        return res.json({ success: false, fallback: true });
      }

      const prompt = [
        'Bạn là chuyên gia khí tượng hàng hải vùng biển Quảng Ngãi - Lý Sơn. Hãy đánh giá rủi ro an toàn cho tuyến phương tiện VR-SB Đảo Lớn - Đảo Bé dựa trên thông tin thời tiết sau:',
        serializedWeather,
        '',
        'Tiêu chuẩn đánh giá an toàn VR-SB:',
        '- Gió cấp 6 trở lên hoặc sóng cao >= 2.0m: Cân nhắc tạm dừng xuất bến (HIGH risk).',
        '- Gió cấp 5, sóng 1.5m - 2.0m: Theo dõi sát sao, tàu nhỏ hạn chế (MEDIUM risk).',
        '- Gió cấp 4 trở xuống, sóng < 1.5m: An toàn xuất bến bình thường (LOW risk).',
        '',
        'Trả về JSON duy nhất:',
        '{',
        '  "riskLevel": "LOW" | "MEDIUM" | "HIGH",',
        '  "summaryLines": ["dòng 1", "dòng 2", "dòng 3"],',
        '  "recommendation": "CONTINUE_NORMAL" | "MONITOR_CLOSELY" | "CONSIDER_SUSPENSION",',
        '  "recommendationText": "Khuyến nghị chi tiết cho Cảng vụ và Sở",',
        '  "affectedVesselTypes": ["Loại phương tiện bị ảnh hưởng nếu có"]',
        '}',
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
        },
      });

      const parsed = JSON.parse(response.text || '{}');
      return res.json({ success: true, data: parsed });
    } catch (err: any) {
      console.error('Lỗi khi gọi Gemini API (/api/ai/weather):', err?.message || err);
      return res.status(500).json({ success: false, error: 'Không thể phân tích dữ liệu thời tiết lúc này.' });
    }
  });

  // 4. Endpoint soạn thảo báo cáo hành chính định kỳ
  app.post('/api/ai/report', async (req: Request, res: Response) => {
    try {
      const period = String(req.body?.period || 'ĐỊNH KỲ').trim().slice(0, 120);
      const stats = req.body?.stats && typeof req.body.stats === 'object' ? req.body.stats : {};
      const serializedStats = JSON.stringify(stats, null, 2);
      if (serializedStats.length > 100_000) {
        return res.status(400).json({ error: 'Dữ liệu thống kê vượt quá kích thước cho phép.' });
      }

      if (!ai) {
        return res.json({ success: false, fallback: true });
      }

      const prompt = [
        `Bạn là chuyên viên Phòng An toàn giao thông - Sở Xây dựng tỉnh Quảng Ngãi. Hãy soạn thảo dự thảo Báo cáo hành chính phục vụ công tác cấp lệnh điện tử phương tiện VR-SB tuyến Đảo Lớn - Đảo Bé kỳ: ${period}.`,
        'Số liệu thống kê:',
        serializedStats,
        '',
        'Yêu cầu thể thức văn bản hành chính Việt Nam:',
        '- Tiêu đề in hoa, kính gửi Lãnh đạo Sở.',
        '- Nêu rõ: tình hình vận tải, khối lượng vận chuyển hành khách và hàng hóa, công tác kiểm soát điều kiện an toàn, hiệu quả chuyển đổi số quy trình cấp lệnh điện tử.',
        '- Đề xuất phương hướng tới.',
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
      });

      return res.json({ success: true, text: response.text || '' });
    } catch (err: any) {
      console.error('Lỗi khi gọi Gemini API (/api/ai/report):', err?.message || err);
      return res.status(500).json({ success: false, error: 'Không thể soạn thảo báo cáo lúc này.' });
    }
  });

  // 5. Endpoint truyền dữ liệu trực tuyến dạng dòng (Server-Sent Events streaming)
  app.post('/api/ai/chat-stream', async (req: Request, res: Response) => {
    const rawPrompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    const rawSystemInstruction =
      typeof req.body?.systemInstruction === 'string'
        ? req.body.systemInstruction.trim().slice(0, 2000)
        : undefined;

    if (!rawPrompt) {
      return res.status(400).json({ error: 'Thiếu nội dung prompt' });
    }
    const prompt = rawPrompt.slice(0, 8000);

    if (!ai) {
      return res.status(503).json({ error: 'Server chưa được cấu hình GEMINI_API_KEY' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    let clientClosed = false;
    req.on('close', () => {
      clientClosed = true;
    });

    try {
      const streamResponse = await ai.models.generateContentStream({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: rawSystemInstruction ? { systemInstruction: rawSystemInstruction } : undefined,
      });

      for await (const chunk of streamResponse) {
        if (clientClosed || res.writableEnded) break;
        const text = chunk.text || '';
        if (text) {
          res.write(`data: ${JSON.stringify({ chunk: text })}\n\n`);
        }
      }

      if (!clientClosed && !res.writableEnded) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
    } catch (err: any) {
      console.error('Lỗi streaming Gemini API:', err?.message || err);
      if (!clientClosed && !res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({ error: 'Không thể duy trì luồng phản hồi AI lúc này.' })}\n\n`
        );
        res.end();
      }
    }
  });

  // 6. Generic generate content proxy (với allowlist cấu hình an toàn)
  app.post('/api/ai/generate', async (req: Request, res: Response) => {
    try {
      const rawPrompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
      if (!rawPrompt) {
        return res.status(400).json({ error: 'Thiếu prompt' });
      }
      const prompt = rawPrompt.slice(0, 8000);

      if (!ai) {
        return res.status(503).json({ error: 'Thiếu GEMINI_API_KEY trên server' });
      }

      const rawConfig = req.body?.config && typeof req.body.config === 'object' ? req.body.config : null;
      const safeConfig: Record<string, unknown> = {};
      if (rawConfig) {
        if (typeof rawConfig.maxOutputTokens === 'number' && Number.isFinite(rawConfig.maxOutputTokens)) {
          safeConfig.maxOutputTokens = Math.min(4096, Math.max(16, Math.floor(rawConfig.maxOutputTokens)));
        }
        if (typeof rawConfig.systemInstruction === 'string' && rawConfig.systemInstruction.trim()) {
          safeConfig.systemInstruction = rawConfig.systemInstruction.trim().slice(0, 2000);
        }
        if (rawConfig.responseMimeType === 'application/json' || rawConfig.responseMimeType === 'text/plain') {
          safeConfig.responseMimeType = rawConfig.responseMimeType;
        }
      }

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: Object.keys(safeConfig).length > 0 ? safeConfig : undefined,
      });

      return res.json({ success: true, text: response.text });
    } catch (err: any) {
      console.error('Lỗi Gemini Generate:', err?.message || err);
      return res.status(500).json({ success: false, error: 'Không thể xử lý yêu cầu AI lúc này.' });
    }
  });

  // 7. Endpoint AI đọc, đối chiếu tên và tự động bóc tách Số GCNKNCM / Hạn bằng / Thời hạn giấy tờ
  const ALLOWED_CERT_MIME_TYPES = new Set([
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/webp',
    'image/gif',
    'application/pdf',
  ]);

  const parseGeminiJsonObject = (rawText?: string): Record<string, any> => {
    const cleaned = String(rawText || '')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    if (!cleaned) return {};
    try {
      const parsed = JSON.parse(cleaned);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, any>) : {};
    } catch {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start !== -1 && end > start) {
        try {
          const parsed = JSON.parse(cleaned.slice(start, end + 1));
          return parsed && typeof parsed === 'object' ? (parsed as Record<string, any>) : {};
        } catch {
          return {};
        }
      }
      return {};
    }
  };

  // Bộ đệm chống gọi trùng ảnh và giới hạn đồng thời tránh vượt ngưỡng RPM (429)
  const certAnalysisCache = new Map<string, { verification: Record<string, unknown>; expiresAt: number }>();
  const CERT_CACHE_TTL_MS = 10 * 60 * 1000;
  const MAX_CERT_CACHE_ENTRIES = 60;
  let activeCertAiJobs = 0;
  const MAX_CONCURRENT_CERT_AI = 2;
  const certAiWaitQueue: Array<() => void> = [];
  const DEFAULT_CERT_AI_MODELS = [
    'gemini-4-hydrogen',
    'gemini-3.1-flash-lite',
    'gemini-3.1-flash-lite-preview',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
  ];
  const ENV_CERT_AI_MODELS = String(process.env.GEMINI_CERT_MODELS || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const CERT_AI_MODELS: string[] = Array.from(
    new Set([...ENV_CERT_AI_MODELS, ...DEFAULT_CERT_AI_MODELS])
  );
  const certModelCooldownUntil = new Map<string, number>();
  const certModelOverloadUntil = new Map<string, number>();
  const certModelNotFoundUntil = new Map<string, number>();

  const isGeminiQuotaError = (err: any): boolean => {
    const rawMsg = String(err?.message || err || '');
    const statusCode = Number(err?.status || err?.code || 0);
    return (
      statusCode === 429 ||
      /RESOURCE_EXHAUSTED|TOO_MANY_REQUESTS|QUOTA|RATE_LIMIT|429/i.test(rawMsg)
    );
  };

  const isGeminiModelNotFoundError = (err: any): boolean => {
    const rawMsg = String(err?.message || err || '');
    const statusCode = Number(err?.status || err?.code || 0);
    return (
      statusCode === 404 ||
      /NOT_FOUND|MODEL.*NOT\s+FOUND|IS\s+NOT\s+FOUND\s+FOR\s+API\s+VERSION|"code"\s*:\s*404/i.test(
        rawMsg
      )
    );
  };

  const isGeminiTransientUnavailableError = (err: any): boolean => {
    const rawMsg = String(err?.message || err || '');
    const statusCode = Number(err?.status || err?.code || 0);
    return (
      statusCode === 503 ||
      statusCode === 502 ||
      statusCode === 504 ||
      /UNAVAILABLE|HIGH\s+DEMAND|OVERLOADED|TRY\s+AGAIN\s+LATER|SERVICE_UNAVAILABLE|DEADLINE_EXCEEDED|"code"\s*:\s*503/i.test(
        rawMsg
      )
    );
  };

  const isGeminiModelUnsupportedArgError = (err: any): boolean => {
    const rawMsg = String(err?.message || err || '');
    const statusCode = Number(err?.status || err?.code || 0);
    return (
      statusCode === 400 &&
      !/API_KEY_INVALID|INVALID_API_KEY/i.test(rawMsg) &&
      /thinking|model|unsupported|responseSchema|responseMimeType|INVALID_ARGUMENT/i.test(rawMsg)
    );
  };

  const getAllCertModelsCooldownRemainingSec = (): number => {
    const now = Date.now();
    let minWaitMs = Infinity;
    for (const modelName of CERT_AI_MODELS) {
      if ((certModelNotFoundUntil.get(modelName) || 0) > now) continue;
      const until = certModelCooldownUntil.get(modelName) || 0;
      if (until <= now) return 0;
      minWaitMs = Math.min(minWaitMs, until - now);
    }
    return minWaitMs === Infinity ? 0 : Math.max(5, Math.ceil(minWaitMs / 1000));
  };

  const generateCertWithFallback = async (
    contents: any,
    schemaConfig: Record<string, any> = {}
  ): Promise<{ text: string; modelUsed: string }> => {
    let lastErr: any = null;
    const attemptSummaries: string[] = [];
    const maxPasses = 3;

    for (let pass = 0; pass < maxPasses; pass += 1) {
      const now = Date.now();
      const existingModels = CERT_AI_MODELS.filter(
        (modelName) => (certModelNotFoundUntil.get(modelName) || 0) <= now
      );
      const availablePool = existingModels.length > 0 ? existingModels : [...CERT_AI_MODELS];
      const nonQuotaModels = availablePool.filter(
        (modelName) => (certModelCooldownUntil.get(modelName) || 0) <= now
      );
      const basePool = nonQuotaModels.length > 0 ? nonQuotaModels : availablePool;
      // Ưu tiên mô hình không bị 503 quá tải gần đây trước, vẫn giữ mô hình còn lại để dự phòng
      const orderedModels = [...basePool].sort((a, b) => {
        const aBusy = (certModelOverloadUntil.get(a) || 0) > now ? 1 : 0;
        const bBusy = (certModelOverloadUntil.get(b) || 0) > now ? 1 : 0;
        return aBusy - bBusy;
      });
      let sawTransientUnavailable = false;

      for (const modelName of orderedModels) {
        try {
          const modelConfig =
            modelName === 'gemini-4-hydrogen'
              ? {
                  thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
                  ...schemaConfig,
                }
              : { ...schemaConfig };

          const response = await ai!.models.generateContent({
            model: modelName,
            contents,
            config: Object.keys(modelConfig).length > 0 ? modelConfig : undefined,
          });
          certModelOverloadUntil.delete(modelName);
          return { text: response.text || '', modelUsed: modelName };
        } catch (err: any) {
          lastErr = err;
          const errCode = Number(err?.status || err?.code || 0) || 'ERR';
          attemptSummaries.push(`${modelName}:${errCode}`);
          if (isGeminiModelNotFoundError(err)) {
            certModelNotFoundUntil.set(modelName, Date.now() + 30 * 60 * 1000);
            console.warn(
              `[AI] Model ${modelName} không khả dụng trên khóa API hiện tại (404), chuyển sang mô hình dự phòng...`
            );
            continue;
          }
          if (isGeminiModelUnsupportedArgError(err)) {
            certModelNotFoundUntil.set(modelName, Date.now() + 10 * 60 * 1000);
            console.warn(
              `[AI] Model ${modelName} từ chối tham số yêu cầu (400), chuyển sang mô hình dự phòng...`
            );
            continue;
          }
          if (isGeminiQuotaError(err)) {
            certModelCooldownUntil.set(modelName, Date.now() + 60 * 1000);
            console.warn(`[AI] Model ${modelName} đạt giới hạn (429), chuyển sang mô hình dự phòng...`);
            continue;
          }
          if (isGeminiTransientUnavailableError(err)) {
            sawTransientUnavailable = true;
            certModelOverloadUntil.set(modelName, Date.now() + 20 * 1000);
            console.warn(
              `[AI] Model ${modelName} đang quá tải tạm thời (503), chuyển sang mô hình dự phòng...`
            );
            continue;
          }
          throw err;
        }
      }

      if (sawTransientUnavailable && pass < maxPasses - 1) {
        const delayMs = pass === 0 ? 2000 : 4000;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      break;
    }

    const finalErr: any = lastErr || new Error('AI_TEMPORARILY_UNAVAILABLE');
    if (finalErr && typeof finalErr === 'object') {
      finalErr.triedModels = attemptSummaries;
    }
    throw finalErr;
  };

  const acquireCertAiSlot = async (): Promise<void> => {
    if (activeCertAiJobs < MAX_CONCURRENT_CERT_AI) {
      activeCertAiJobs += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      certAiWaitQueue.push(() => {
        activeCertAiJobs += 1;
        resolve();
      });
    });
  };

  const releaseCertAiSlot = (): void => {
    activeCertAiJobs = Math.max(0, activeCertAiJobs - 1);
    const next = certAiWaitQueue.shift();
    if (next) next();
  };

  app.post('/api/ai/analyze-certificate', async (req: Request, res: Response) => {
    let slotAcquired = false;
    try {
      if (!ai) {
        return res.status(503).json({
          success: false,
          error: 'MISSING_GEMINI_API_KEY',
          message: 'Máy chủ chưa cấu hình GEMINI_API_KEY nên chưa thể chạy AI đối chiếu và bóc tách giấy chứng nhận.',
        });
      }

      const mode = req.body?.mode === 'VESSEL_DOCUMENT' ? 'VESSEL_DOCUMENT' : 'CREW_CERTIFICATE';
      const rawData = typeof req.body?.fileBase64 === 'string' ? req.body.fileBase64.trim() : '';
      let mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim().toLowerCase() : '';
      let cleanBase64 = rawData;

      const dataUrlMatch = rawData.match(/^data:([^;]+);base64,(.+)$/i);
      if (dataUrlMatch) {
        mimeType = mimeType || dataUrlMatch[1].trim().toLowerCase();
        cleanBase64 = dataUrlMatch[2].trim();
      }
      if (mimeType === 'image/jpg') {
        mimeType = 'image/jpeg';
      }

      if (!cleanBase64 || !mimeType || !ALLOWED_CERT_MIME_TYPES.has(mimeType)) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_FILE_PAYLOAD',
          message: 'Chỉ hỗ trợ phân tích AI với tệp ảnh (JPG, PNG, WEBP) hoặc PDF hợp lệ.',
        });
      }

      // Giới hạn tối đa ~15MB dữ liệu gốc (~20MB base64)
      if (cleanBase64.length > 21 * 1024 * 1024) {
        return res.status(413).json({
          success: false,
          error: 'FILE_TOO_LARGE',
          message: 'Tệp giấy tờ vượt quá giới hạn tối đa 15MB để AI phân tích.',
        });
      }

      const expectedFullName = String(req.body?.expectedFullName || '').trim().slice(0, 200);
      const expectedPositionTitle = String(req.body?.expectedPositionTitle || '').trim().slice(0, 120);
      const expectedVesselName = String(req.body?.expectedVesselName || '').trim().slice(0, 160);
      const expectedVesselRegNumber = String(req.body?.expectedVesselRegNumber || '').trim().slice(0, 80);
      const documentCategory = String(req.body?.documentCategory || '').trim().slice(0, 80);

      const cacheKey = crypto
        .createHash('sha256')
        .update(`${mode}|${mimeType}|${expectedFullName}|${expectedVesselName}|${expectedVesselRegNumber}|`)
        .update(cleanBase64)
        .digest('hex');

      const cached = certAnalysisCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return res.json({ success: true, verification: cached.verification });
      }

      const cooldownRemaining = getAllCertModelsCooldownRemainingSec();
      if (cooldownRemaining > 0) {
        res.setHeader('Retry-After', String(cooldownRemaining));
        return res.status(429).json({
          success: false,
          error: 'AI_RATE_LIMITED',
          retryAfterSeconds: cooldownRemaining,
          message: `Hệ thống AI tạm thời đạt giới hạn lượt gọi. Vui lòng thử lại sau ${cooldownRemaining} giây.`,
        });
      }

      await acquireCertAiSlot();
      slotAcquired = true;

      // Re-check cache & cooldown after waiting in queue
      const cachedAfterWait = certAnalysisCache.get(cacheKey);
      if (cachedAfterWait && cachedAfterWait.expiresAt > Date.now()) {
        return res.json({ success: true, verification: cachedAfterWait.verification });
      }
      const cooldownAfterWait = getAllCertModelsCooldownRemainingSec();
      if (cooldownAfterWait > 0) {
        res.setHeader('Retry-After', String(cooldownAfterWait));
        return res.status(429).json({
          success: false,
          error: 'AI_RATE_LIMITED',
          retryAfterSeconds: cooldownAfterWait,
          message: `Hệ thống AI tạm thời đạt giới hạn lượt gọi. Vui lòng thử lại sau ${cooldownAfterWait} giây.`,
        });
      }

      const inlinePart = {
        inlineData: {
          mimeType,
          data: cleanBase64,
        },
      };

      const storeInCertCache = (verification: Record<string, unknown>) => {
        if (certAnalysisCache.size >= MAX_CERT_CACHE_ENTRIES) {
          const oldestKey = certAnalysisCache.keys().next().value;
          if (oldestKey) certAnalysisCache.delete(oldestKey);
        }
        certAnalysisCache.set(cacheKey, {
          verification,
          expiresAt: Date.now() + CERT_CACHE_TTL_MS,
        });
      };

      if (mode === 'CREW_CERTIFICATE') {
        const prompt = [
          'Bạn là chuyên gia thẩm định hồ sơ đường thủy nội địa Việt Nam (Cục Đường thủy nội địa / Sở Xây dựng).',
          'Hãy đọc ảnh hoặc tệp PDF Giấy chứng nhận khả năng chuyên môn (GCNKNCM) / Chứng chỉ chuyên môn thuyền viên đính kèm và trích xuất chính xác thông tin thực tế in trên giấy tờ.',
          expectedFullName
            ? `Tên thuyền viên đang được chọn từ danh bạ trên hồ sơ để đối chiếu: "${expectedFullName}"${expectedPositionTitle ? ` (Chức danh: ${expectedPositionTitle})` : ''}.`
            : 'Chưa có tên đối chiếu từ danh bạ.',
          '',
          'Yêu cầu bắt buộc:',
          '1. Đọc chính xác tuyệt đối "Họ và tên" (holderName) in trên giấy chứng nhận (giữ nguyên dấu tiếng Việt). Nếu không thấy hoặc ảnh mờ không đọc được thì để chuỗi rỗng "".',
          '2. Đọc chính xác "Số GCNKNCM / Số bằng / Số chứng chỉ" (certNumber), ví dụ: "12345/GCN-ĐTNĐ" hoặc "QNg-TT-0012". Không tự bịa số nếu không có.',
          '3. Đọc "Chức danh / Hạng bằng" (positionTitle), ví dụ: Thuyền trưởng hạng nhất, Máy trưởng hạng nhì, Thủy thủ...',
          '4. Đọc "Ngày cấp" (issueDate) và "Ngày hết hạn / Có giá trị đến / Hạn bằng" (expireDate) chuẩn hóa về định dạng YYYY-MM-DD. Nếu giấy ghi "Không thời hạn" / "Vô thời hạn" / "Không có thời hạn" thì đặt isIndefinite = true và expireDate = "".',
          '5. Ghi rõ chuỗi thời hạn đọc được (validityText), ví dụ: "Đến 20/08/2028" hoặc "Không thời hạn".',
          '6. Đối chiếu holderName đọc được với tên chọn từ danh bạ để đánh giá nameMatchStatus: MATCH (trùng tên, bỏ qua hoa thường), PARTIAL (gần giống/lệch nhẹ chữ đệm hoặc dấu), MISMATCH (khác người hoàn toàn), UNREADABLE (không đọc được tên trên giấy).',
          '7. Viết summary ngắn gọn bằng tiếng Việt (1 câu).',
        ].join('\n');

        const { text: rawResponseText, modelUsed } = await generateCertWithFallback(
          { parts: [inlinePart, { text: prompt }] },
          {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                holderName: { type: Type.STRING, description: 'Họ và tên người được cấp in trên giấy chứng nhận' },
                positionTitle: { type: Type.STRING, description: 'Chức danh / Hạng bằng in trên giấy chứng nhận' },
                certNumber: { type: Type.STRING, description: 'Số GCNKNCM / Số bằng / Số chứng chỉ' },
                issueDate: { type: Type.STRING, description: 'Ngày cấp định dạng YYYY-MM-DD hoặc chuỗi rỗng' },
                expireDate: { type: Type.STRING, description: 'Ngày hết hạn / hạn bằng định dạng YYYY-MM-DD hoặc chuỗi rỗng' },
                isIndefinite: { type: Type.BOOLEAN, description: 'True nếu chứng chỉ ghi không thời hạn' },
                validityText: { type: Type.STRING, description: 'Mô tả thời hạn đọc được trên giấy tờ' },
                nameMatchStatus: {
                  type: Type.STRING,
                  description: 'MATCH | PARTIAL | MISMATCH | UNREADABLE',
                },
                comparisonNote: { type: Type.STRING, description: 'Ghi chú đối chiếu tên bằng tiếng Việt' },
                confidence: { type: Type.STRING, description: 'HIGH | MEDIUM | LOW' },
                summary: { type: Type.STRING, description: 'Tóm tắt ngắn gọn kết quả đọc chứng chỉ' },
              },
            },
          }
        );

        const parsed = parseGeminiJsonObject(rawResponseText);
        const extractedHolderName = String(parsed.holderName || '').trim();
        const extractedCertNumber = String(parsed.certNumber || '').trim();
        const extractedIssueDate = normalizeExtractedIsoDate(parsed.issueDate);
        const extractedExpireDate = normalizeExtractedIsoDate(parsed.expireDate);
        const isIndefinite = Boolean(parsed.isIndefinite);
        const deterministicMatch = compareCrewCertificateName(extractedHolderName, expectedFullName);

        const validityText =
          String(parsed.validityText || '').trim() ||
          (isIndefinite
            ? 'Không thời hạn'
            : extractedExpireDate
            ? `Có giá trị đến ${extractedExpireDate.split('-').reverse().join('/')}`
            : '');

        const confidenceRaw = String(parsed.confidence || 'MEDIUM').toUpperCase();
        const confidence: 'HIGH' | 'MEDIUM' | 'LOW' =
          confidenceRaw === 'HIGH' || confidenceRaw === 'LOW' ? confidenceRaw : 'MEDIUM';

        const verification = {
          mode: 'CREW_CERTIFICATE',
          checkedAt: new Date().toISOString(),
          model: modelUsed,
          confidence,
          expectedName: expectedFullName,
          extractedHolderName,
          extractedPositionTitle: String(parsed.positionTitle || '').trim(),
          nameMatchStatus: deterministicMatch.status,
          comparisonNote: deterministicMatch.note,
          extractedCertNumber,
          extractedIssueDate,
          extractedExpireDate,
          isIndefinite,
          validityText,
          summary: String(parsed.summary || '').trim() || deterministicMatch.note,
        };
        storeInCertCache(verification);

        return res.json({ success: true, verification });
      }

      // Chế độ đọc giấy tờ phương tiện / biên lai / bảo hiểm ở Bước 5
      const vesselPrompt = [
        'Bạn là chuyên gia thẩm định hồ sơ phương tiện thủy nội địa VR-SB tại Việt Nam.',
        `Hãy đọc tệp ảnh/PDF giấy tờ phương tiện (nhóm: ${documentCategory || 'GIẤY TỜ PHƯƠNG TIỆN'}) và trích xuất chính xác thông tin thực tế in trên giấy tờ.`,
        expectedVesselName || expectedVesselRegNumber
          ? `Phương tiện đang khai trên hồ sơ để đối chiếu: Tên tàu "${expectedVesselName}", Số đăng ký "${expectedVesselRegNumber}".`
          : '',
        '',
        'Yêu cầu bắt buộc:',
        '1. Đọc tên loại giấy tờ (documentTitle), tên phương tiện (vesselName), số đăng ký phương tiện (vesselRegNumber, VD: QNg-0237).',
        '2. Đọc số giấy chứng nhận / số sổ đăng kiểm / số hợp đồng bảo hiểm / mã giao dịch biên lai (certNumber).',
        '3. Đọc ngày cấp (issueDate) và ngày hết hạn / có giá trị đến / thời hạn hiệu lực (expireDate) theo định dạng YYYY-MM-DD. Nếu hiệu lực lâu dài / không thời hạn thì đặt isIndefinite = true và expireDate = "".',
        '4. Ghi chuỗi mô tả thời hạn hiệu lực đọc được (validityText).',
        '5. Không tự suy đoán hay bịa số nếu trên giấy không ghi rõ.',
      ]
        .filter(Boolean)
        .join('\n');

      const { text: rawVesselText, modelUsed: vesselModelUsed } = await generateCertWithFallback(
        { parts: [inlinePart, { text: vesselPrompt }] },
        {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              documentTitle: { type: Type.STRING, description: 'Tên loại giấy tờ in trên văn bản' },
              vesselName: { type: Type.STRING, description: 'Tên phương tiện in trên giấy tờ' },
              vesselRegNumber: { type: Type.STRING, description: 'Số đăng ký phương tiện' },
              certNumber: { type: Type.STRING, description: 'Số giấy chứng nhận / số sổ / số biên lai' },
              issueDate: { type: Type.STRING, description: 'Ngày cấp YYYY-MM-DD hoặc chuỗi rỗng' },
              expireDate: { type: Type.STRING, description: 'Ngày hết hạn YYYY-MM-DD hoặc chuỗi rỗng' },
              isIndefinite: { type: Type.BOOLEAN, description: 'True nếu hiệu lực lâu dài / không thời hạn' },
              validityText: { type: Type.STRING, description: 'Mô tả thời hạn hiệu lực đọc được' },
              confidence: { type: Type.STRING, description: 'HIGH | MEDIUM | LOW' },
              summary: { type: Type.STRING, description: 'Tóm tắt ngắn gọn kết quả bóc tách' },
            },
          },
        }
      );

      const parsed = parseGeminiJsonObject(rawVesselText);
      const extractedVesselName = String(parsed.vesselName || '').trim();
      const extractedVesselRegNumber = String(parsed.vesselRegNumber || '').trim();
      const extractedCertNumber = String(parsed.certNumber || '').trim();
      const extractedIssueDate = normalizeExtractedIsoDate(parsed.issueDate);
      const extractedExpireDate = normalizeExtractedIsoDate(parsed.expireDate);
      const isIndefinite = Boolean(parsed.isIndefinite);
      const vesselMatch = compareVesselDocumentIdentity({
        extractedVesselName,
        extractedVesselRegNumber,
        expectedVesselName,
        expectedVesselRegNumber,
      });

      const validityText =
        String(parsed.validityText || '').trim() ||
        (isIndefinite
          ? 'Hiệu lực lâu dài'
          : extractedExpireDate
          ? `Có giá trị đến ${extractedExpireDate.split('-').reverse().join('/')}`
          : '');

      const confidenceRaw = String(parsed.confidence || 'MEDIUM').toUpperCase();
      const confidence: 'HIGH' | 'MEDIUM' | 'LOW' =
        confidenceRaw === 'HIGH' || confidenceRaw === 'LOW' ? confidenceRaw : 'MEDIUM';

      const verification = {
        mode: 'VESSEL_DOCUMENT',
        checkedAt: new Date().toISOString(),
        model: vesselModelUsed,
        confidence,
        expectedName: [expectedVesselName, expectedVesselRegNumber].filter(Boolean).join(' — '),
        extractedDocumentTitle: String(parsed.documentTitle || '').trim(),
        extractedVesselName,
        extractedVesselRegNumber,
        nameMatchStatus: vesselMatch.status,
        comparisonNote: vesselMatch.note,
        extractedCertNumber,
        extractedIssueDate,
        extractedExpireDate,
        isIndefinite,
        validityText,
        summary: String(parsed.summary || '').trim() || vesselMatch.note,
      };
      storeInCertCache(verification);

      return res.json({ success: true, verification });
    } catch (err: any) {
      const rawMsg = String(err?.message || err || '');
      const statusCode = Number(err?.status || err?.code || 0);
      const triedModels = Array.isArray(err?.triedModels) ? err.triedModels : [];
      console.error(
        'Lỗi AI phân tích giấy chứng nhận (/api/ai/analyze-certificate):',
        rawMsg,
        triedModels.length > 0 ? `[tried: ${triedModels.join(', ')}]` : ''
      );
      const isKeyErr =
        statusCode === 403 || /API_KEY_INVALID|INVALID_API_KEY|PERMISSION_DENIED|403/i.test(rawMsg);
      const isQuotaErr = isGeminiQuotaError(err);
      const isUnavailableErr = !isKeyErr && isGeminiTransientUnavailableError(err);
      if (isQuotaErr) {
        const retryAfterSeconds = Math.max(45, getAllCertModelsCooldownRemainingSec());
        res.setHeader('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          success: false,
          error: 'AI_RATE_LIMITED',
          retryAfterSeconds,
          triedModels,
          message: `Hệ thống AI tạm thời đạt giới hạn lượt gọi (429). Vui lòng thử lại sau ${retryAfterSeconds} giây.`,
        });
      }
      if (isUnavailableErr) {
        const retryAfterSeconds = 8;
        res.setHeader('Retry-After', String(retryAfterSeconds));
        return res.status(503).json({
          success: false,
          error: 'AI_TEMPORARILY_UNAVAILABLE',
          retryAfterSeconds,
          triedModels,
          message:
            'Các mô hình AI dự phòng đang quá tải tạm thời (503). Hệ thống sẽ tự động chờ vài giây và thử lại.',
        });
      }
      const friendlyMsg = isKeyErr
        ? 'Khóa GEMINI_API_KEY trên máy chủ không hợp lệ hoặc bị từ chối quyền truy cập. Vui lòng kiểm tra lại GEMINI_API_KEY.'
        : 'AI chưa thể phân tích tệp giấy chứng nhận này. Vui lòng kiểm tra chất lượng ảnh/PDF và thử lại.';
      return res.status(isKeyErr ? 503 : 500).json({
        success: false,
        error: isKeyErr ? 'INVALID_GEMINI_API_KEY' : 'AI_ANALYSIS_FAILED',
        triedModels,
        message: friendlyMsg,
      });
    } finally {
      if (slotAcquired) {
        releaseCertAiSlot();
      }
    }
  });

  // =========================================================================
  // LƯU TRỮ HỒ SƠ CHUYẾN, GIẤY TỜ & LỆNH CẤP PHÉP THEO MÃ HỒ SƠ TRÊN SERVER
  // =========================================================================

  // =========================================================================
  // CẤU HÌNH THÔNG TIN LIÊN HỆ QUẢN TRỊ HỆ THỐNG (ĐỒNG BỘ TOÀN SERVER)
  // =========================================================================
  const legacySystemConfigDir = path.join(__dirname, 'CAPLENHVAORA', '_system_config');
  const adminContactFilePath = path.join(systemConfigDir, 'admin-contact.json');
  const legacyAdminContactFilePath = path.join(legacySystemConfigDir, 'admin-contact.json');
  const DEFAULT_SERVER_ADMIN_CONTACT = {
    email: 'hanh.atgtqn@gmail.com, pvantho@gmail.com',
    name: 'Phòng An toàn giao thông — Sở Xây dựng tỉnh Quảng Ngãi',
    phone: '0914 000 001',
  };
  const EMAIL_REGEX = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;

  const readServerAdminContact = () => {
    try {
      const targetPath = fs.existsSync(adminContactFilePath)
        ? adminContactFilePath
        : fs.existsSync(legacyAdminContactFilePath)
        ? legacyAdminContactFilePath
        : null;
      if (targetPath) {
        const raw = fs.readFileSync(targetPath, 'utf8');
        const parsed = JSON.parse(raw) as {
          email?: string;
          name?: string;
          phone?: string;
          updatedAt?: string;
        };
        if (typeof parsed.email === 'string' && parsed.email.trim()) {
          const normalizedContactEmail = parsed.email
            .trim()
            .replace(/pvtho@pdu\.edu\.vn/gi, 'hanh.atgtqn@gmail.com')
            .replace(/hanh\.atgt@gmail\.com/gi, 'hanh.atgtqn@gmail.com');
          return {
            email: normalizedContactEmail,
            name:
              typeof parsed.name === 'string' && parsed.name.trim()
                ? parsed.name.trim()
                : DEFAULT_SERVER_ADMIN_CONTACT.name,
            phone:
              typeof parsed.phone === 'string'
                ? parsed.phone.trim()
                : DEFAULT_SERVER_ADMIN_CONTACT.phone,
            updatedAt: parsed.updatedAt || null,
          };
        }
      }
    } catch {
      // fallback default
    }
    return { ...DEFAULT_SERVER_ADMIN_CONTACT, updatedAt: null };
  };

  const resolveCallerVerifiedRole = async (
    req: Request
  ): Promise<{ role: string; status: string } | null> => {
    const authSession = (req as any).authSession as { uid?: string; email?: string } | undefined;
    const callerEmail = String(authSession?.email || '').trim().toLowerCase();
    const callerUid = String(authSession?.uid || '').trim();
    if (!callerEmail || !callerUid) return null;
    if (isConfiguredAdminEmail(callerEmail)) {
      return { role: 'ADMIN', status: 'ACTIVE' };
    }

    const cached = verifiedUserRoleCache.get(callerUid);
    if (cached && cached.expiresAt > Date.now()) {
      return { role: cached.role, status: cached.status };
    }

    const firebaseIdToken =
      typeof req.headers['x-firebase-id-token'] === 'string'
        ? req.headers['x-firebase-id-token'].trim()
        : '';

    if (firebaseIdToken && FIREBASE_PROJECT_ID && FIRESTORE_DATABASE_ID) {
      try {
        const verified = await verifyToken(firebaseIdToken, FIREBASE_PROJECT_ID);
        if (verified.uid === callerUid) {
          const docUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
            FIREBASE_PROJECT_ID
          )}/databases/${encodeURIComponent(FIRESTORE_DATABASE_ID)}/documents/users/${encodeURIComponent(
            verified.uid
          )}`;
          const fsRes = await fetch(docUrl, {
            headers: { Authorization: `Bearer ${firebaseIdToken}` },
          });
          if (fsRes.ok) {
            const docJson = (await fsRes.json()) as {
              fields?: {
                role?: { stringValue?: string };
                status?: { stringValue?: string };
              };
            };
            const roleVal = docJson?.fields?.role?.stringValue || '';
            const statusVal = docJson?.fields?.status?.stringValue || '';
            if (roleVal) {
              verifiedUserRoleCache.set(callerUid, {
                role: roleVal,
                status: statusVal,
                expiresAt: Date.now() + 30_000,
              });
              return { role: roleVal, status: statusVal };
            }
          }
        }
      } catch {
        // Không thể xác minh token/vai trò từ Firestore -> thử tra cứu danh bạ cục bộ ở bước dưới
      }
    }

    const dirEntry = emailNotificationService
      .readRoleDirectory()
      .entries.find((e) => e.email.toLowerCase() === callerEmail);
    if (dirEntry && dirEntry.role) {
      return { role: dirEntry.role, status: 'ACTIVE' };
    }
    return null;
  };

  const isCallerSystemAdmin = async (req: Request): Promise<boolean> => {
    const authSession = (req as any).authSession as { uid?: string; email?: string } | undefined;
    const callerEmail = String(authSession?.email || '').trim().toLowerCase();
    const callerUid = String(authSession?.uid || '').trim();
    if (!callerEmail || !callerUid) return false;
    if (isConfiguredAdminEmail(callerEmail)) return true;

    const cached = verifiedUserRoleCache.get(callerUid);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.role === 'ADMIN' && cached.status === 'ACTIVE';
    }

    const firebaseIdToken =
      typeof req.headers['x-firebase-id-token'] === 'string'
        ? req.headers['x-firebase-id-token'].trim()
        : '';

    if (firebaseIdToken && FIREBASE_PROJECT_ID && FIRESTORE_DATABASE_ID) {
      try {
        const verified = await verifyToken(firebaseIdToken, FIREBASE_PROJECT_ID);
        if (verified.uid === callerUid) {
          const docUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
            FIREBASE_PROJECT_ID
          )}/databases/${encodeURIComponent(FIRESTORE_DATABASE_ID)}/documents/users/${encodeURIComponent(
            verified.uid
          )}`;
          const fsRes = await fetch(docUrl, {
            headers: { Authorization: `Bearer ${firebaseIdToken}` },
          });
          if (fsRes.ok) {
            const docJson = (await fsRes.json()) as {
              fields?: {
                role?: { stringValue?: string };
                status?: { stringValue?: string };
              };
            };
            const roleVal = docJson?.fields?.role?.stringValue || '';
            const statusVal = docJson?.fields?.status?.stringValue || '';
            verifiedUserRoleCache.set(callerUid, {
              role: roleVal,
              status: statusVal,
              expiresAt: Date.now() + 30_000,
            });
            return roleVal === 'ADMIN' && statusVal === 'ACTIVE';
          }
        }
      } catch {
        return false;
      }
    }
    return false;
  };

  const requireSystemAdmin = async (req: Request, res: Response, next: NextFunction) => {
    const authSession = (req as any).authSession as { uid?: string; email?: string } | undefined;
    const callerEmail = String(authSession?.email || '').trim().toLowerCase();
    const callerUid = String(authSession?.uid || '').trim();

    if (!callerEmail || !callerUid) {
      return res.status(401).json({
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Phiên đăng nhập không hợp lệ. Vui lòng đăng nhập lại.',
      });
    }

    if (await isCallerSystemAdmin(req)) {
      return next();
    }

    return res.status(403).json({
      success: false,
      error: 'FORBIDDEN',
      message: 'Chỉ tài khoản Quản trị hệ thống mới được phép thực hiện thao tác quản trị này.',
    });
  };

  const DUTY_SHIFT_FORBIDDEN_ROLES = new Set(['CAPTAIN', 'VERIFIER', 'UNASSIGNED']);
  const requireDutyShiftMutationRole = async (req: Request, res: Response, next: NextFunction) => {
    const resolved = await resolveCallerVerifiedRole(req);
    if (resolved) {
      if (resolved.status && resolved.status !== 'ACTIVE') {
        return res.status(403).json({
          success: false,
          error: 'FORBIDDEN',
          message: 'Tài khoản chưa được kích hoạt để cập nhật lịch ca trực.',
        });
      }
      if (DUTY_SHIFT_FORBIDDEN_ROLES.has(resolved.role)) {
        return res.status(403).json({
          success: false,
          error: 'FORBIDDEN',
          message: 'Tài khoản của bạn không có quyền thay đổi lịch ca trực.',
        });
      }
    }
    return next();
  };

  app.use('/api/system', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/system/admin-contact', (_req: Request, res: Response) => {
    return res.json({ success: true, contact: readServerAdminContact() });
  });

  app.put(
    '/api/system/admin-contact',
    adminConfigRateLimiter,
    requireActiveSession,
    requireSystemAdmin,
    requireMutationCsrfCheck,
    (req: Request, res: Response) => {
      try {
        const callerEmail = String((req as any).authSession?.email || '').trim().toLowerCase();

        const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().slice(0, 240) : '';
        const rawName = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 180) : '';
        const rawPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim().slice(0, 40) : '';

        const parsedEmails: string[] = rawEmail
          .split(/[,;]+/)
          .map((item: string) => item.trim())
          .filter(Boolean);

        if (parsedEmails.length === 0 || parsedEmails.some((addr: string) => !EMAIL_REGEX.test(addr))) {
          return res.status(400).json({
            success: false,
            error: 'INVALID_ADMIN_EMAIL',
            message: 'Email quản trị hệ thống không hợp lệ. Vui lòng nhập đúng định dạng email.',
          });
        }

        const payload = {
          email: parsedEmails.join(', '),
          name: rawName || DEFAULT_SERVER_ADMIN_CONTACT.name,
          phone: rawPhone,
          updatedAt: new Date().toISOString(),
          updatedByEmail: callerEmail,
        };

        fs.mkdirSync(systemConfigDir, { recursive: true });
        fs.writeFileSync(adminContactFilePath, JSON.stringify(payload, null, 2), 'utf8');

        return res.json({ success: true, contact: payload });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          error: err?.message || 'Không thể lưu cấu hình email quản trị trên máy chủ.',
        });
      }
    }
  );

  // =========================================================================
  // CẤU HÌNH & GỬI EMAIL THÔNG BÁO TỰ ĐỘNG KHI CÓ HỒ SƠ MỚI
  // (Ban Quản lý cảng, Chuyên viên, Trưởng phòng ATGT & Nhóm xử lý tiếp theo)
  // =========================================================================
  app.use('/api/notifications', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get(
    '/api/system/email-notification-config',
    requireActiveSession,
    async (req: Request, res: Response) => {
      try {
        const authSession = (req as any).authSession as { uid?: string; email?: string } | undefined;
        const callerUid = String(authSession?.uid || '').trim();
        const isSuperAdmin = await isCallerSystemAdmin(req);
        const status = emailNotificationService.getStatusAndConfig();

        let directorySummary = status.directorySummary;
        if (isSuperAdmin && directorySummary.total === 0) {
          const firebaseIdToken =
            typeof req.headers['x-firebase-id-token'] === 'string'
              ? req.headers['x-firebase-id-token'].trim()
              : '';
          if (firebaseIdToken) {
            const overlay = await fetchFirestoreEmailRoutingOverlay(callerUid, firebaseIdToken);
            if (overlay.remoteDirectory.length > 0) {
              directorySummary = emailNotificationService.getRoleDirectorySummary(
                overlay.remoteDirectory
              );
            }
          }
        }

        return res.json({
          success: true,
          config: status.config,
          smtpConfigured: status.smtpConfigured,
          smtpHost: isSuperAdmin ? status.smtpHost : '',
          smtpFrom: isSuperAdmin ? status.smtpFrom : '',
          recentLogs: isSuperAdmin ? status.recentLogs : [],
          directorySummary: isSuperAdmin ? directorySummary : undefined,
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          error: err?.message || 'Không thể đọc cấu hình email thông báo.',
        });
      }
    }
  );

  app.put(
    '/api/system/email-notification-config',
    adminConfigRateLimiter,
    requireActiveSession,
    requireSystemAdmin,
    requireMutationCsrfCheck,
    (req: Request, res: Response) => {
      try {
        const callerEmail = String((req as any).authSession?.email || '').trim().toLowerCase();
        const saved = emailNotificationService.saveConfig(
          {
            enabled: req.body?.enabled !== false,
            portDirectorEmails:
              typeof req.body?.portDirectorEmails === 'string' ? req.body.portDirectorEmails : '',
            deptHeadEmails:
              typeof req.body?.deptHeadEmails === 'string' ? req.body.deptHeadEmails : '',
            nextStageExtraEmails:
              typeof req.body?.nextStageExtraEmails === 'string'
                ? req.body.nextStageExtraEmails
                : '',
          },
          callerEmail
        );
        firestoreEmailRoutingCache = null;
        return res.json({ success: true, config: saved });
      } catch (err: any) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_EMAIL_NOTIFICATION_CONFIG',
          message: err?.message || 'Cấu hình danh sách email thông báo không hợp lệ.',
        });
      }
    }
  );

  app.put(
    '/api/system/email-recipient-directory',
    adminConfigRateLimiter,
    requireActiveSession,
    requireSystemAdmin,
    requireMutationCsrfCheck,
    (req: Request, res: Response) => {
      try {
        const callerEmail = String((req as any).authSession?.email || '').trim().toLowerCase();
        const rawEntries = Array.isArray(req.body?.entries) ? req.body.entries : [];
        const snapshot = emailNotificationService.saveRoleDirectory(rawEntries, callerEmail);
        firestoreEmailRoutingCache = null;
        return res.json({
          success: true,
          summary: emailNotificationService.getRoleDirectorySummary(snapshot.entries),
        });
      } catch (err: any) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_RECIPIENT_DIRECTORY',
          message: err?.message || 'Không thể lưu danh bạ email phân quyền.',
        });
      }
    }
  );

  app.post(
    '/api/system/email-notification-test',
    adminConfigRateLimiter,
    requireActiveSession,
    requireSystemAdmin,
    requireMutationCsrfCheck,
    async (req: Request, res: Response) => {
      try {
        const callerEmail = String((req as any).authSession?.email || '').trim().toLowerCase();
        const rawTargets = Array.isArray(req.body?.targetEmails) ? req.body.targetEmails : [];
        const log = await emailNotificationService.sendTestEmail(rawTargets, callerEmail);
        return res.json({
          success: log.status === 'SENT',
          log,
          message:
            log.status === 'SENT'
              ? `Đã gửi email kiểm tra thành công đến ${log.recipients.join(', ')}.`
              : log.error || 'Chưa gửi được email kiểm tra.',
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          message: err?.message || 'Lỗi khi gửi email kiểm tra.',
        });
      }
    }
  );

  app.post(
    '/api/notifications/dossier-email',
    emailDispatchRateLimiter,
    requireActiveSession,
    requireMutationCsrfCheck,
    async (req: Request, res: Response) => {
      try {
        const authSession = (req as any).authSession as { uid?: string; email?: string } | undefined;
        const callerEmail = String(authSession?.email || '').trim().toLowerCase();
        const callerUid = String(authSession?.uid || '').trim();
        const tripNumber = typeof req.body?.tripNumber === 'string' ? req.body.tripNumber.trim() : '';
        const stageRaw = typeof req.body?.stage === 'string' ? req.body.stage.trim() : '';
        const allowedStages = new Set([
          'NEW_DOSSIER_TO_PORT',
          'PORT_APPROVED_TO_DEPT',
          'RESUBMITTED_TO_DEPT',
          'PORT_RETURNED_TO_CAPTAIN',
          'PORT_REJECTED_TO_CAPTAIN',
        ]);
        if (!tripNumber || !allowedStages.has(stageRaw)) {
          return res.status(400).json({
            success: false,
            error: 'INVALID_PAYLOAD',
            message: 'Thiếu mã hồ sơ hoặc bước xử lý không hợp lệ.',
          });
        }

        const firebaseIdToken =
          typeof req.headers['x-firebase-id-token'] === 'string'
            ? req.headers['x-firebase-id-token'].trim()
            : '';
        const overlay = await fetchFirestoreEmailRoutingOverlay(callerUid, firebaseIdToken);

        const log = await emailNotificationService.sendDossierNotification(
          {
            tripNumber,
            vesselName: String(req.body?.vesselName || ''),
            vesselRegNumber: String(req.body?.vesselRegNumber || ''),
            routeName: String(req.body?.routeName || ''),
            departurePortId:
              typeof req.body?.departurePortId === 'string' ? req.body.departurePortId.trim() : '',
            departurePortName: String(req.body?.departurePortName || ''),
            arrivalPortName: String(req.body?.arrivalPortName || ''),
            scheduledDepartureTime: String(req.body?.scheduledDepartureTime || ''),
            passengerCount: Number(req.body?.passengerCount) || 0,
            cargoTons: Number(req.body?.cargoTons) || 0,
            captainName: String(req.body?.captainName || ''),
            declarantName: String(req.body?.declarantName || ''),
            stage: stageRaw as
              | 'NEW_DOSSIER_TO_PORT'
              | 'PORT_APPROVED_TO_DEPT'
              | 'RESUBMITTED_TO_DEPT'
              | 'PORT_RETURNED_TO_CAPTAIN'
              | 'PORT_REJECTED_TO_CAPTAIN',
            isResubmission: Boolean(req.body?.isResubmission),
            noticeNumber: typeof req.body?.noticeNumber === 'string' ? req.body.noticeNumber : undefined,
            returnReason: typeof req.body?.returnReason === 'string' ? req.body.returnReason : undefined,
            returnScopeLabel:
              typeof req.body?.returnScopeLabel === 'string' ? req.body.returnScopeLabel : undefined,
            inspectorName:
              typeof req.body?.inspectorName === 'string' ? req.body.inspectorName : undefined,
            extraRecipients: Array.isArray(req.body?.extraRecipients) ? req.body.extraRecipients : [],
            triggeredByEmail: callerEmail,
            appUrl: typeof req.body?.appUrl === 'string' ? req.body.appUrl : undefined,
          },
          overlay
        );

        console.info(
          `[EmailNotification] stage=${log.stage} trip=${log.tripNumber} status=${log.status} recipients=${log.recipients.length}`
        );

        return res.json({
          success: log.status === 'SENT' || log.status === 'PENDING_SMTP_CONFIG' || log.status === 'SKIPPED_DISABLED',
          log,
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          message: err?.message || 'Không thể xử lý gửi email thông báo hồ sơ.',
        });
      }
    }
  );

  // =========================================================================
  // QUẢN LÝ CA TRỰC (THÊM / CẬP NHẬT / XÓA — ĐỒNG BỘ TOÀN SERVER)
  // =========================================================================
  const dutyShiftsFilePath = path.join(systemConfigDir, 'duty-shifts.json');
  const legacyDutyShiftsFilePath = path.join(legacySystemConfigDir, 'duty-shifts.json');
  const VALID_SHIFT_GROUPS = new Set(['BQL_CANG', 'CHUYEN_VIEN', 'BIEN_PHONG']);
  const VALID_SHIFT_STATUSES = new Set(['SCHEDULED', 'ACTIVE', 'COMPLETED']);

  const readServerDutyShifts = (): { initialized: boolean; shifts: Record<string, any>[] } => {
    try {
      const targetPath = fs.existsSync(dutyShiftsFilePath)
        ? dutyShiftsFilePath
        : fs.existsSync(legacyDutyShiftsFilePath)
        ? legacyDutyShiftsFilePath
        : null;
      if (targetPath) {
        const raw = fs.readFileSync(targetPath, 'utf8');
        const parsed = JSON.parse(raw) as { shifts?: Record<string, any>[] } | Record<string, any>[];
        const list = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.shifts)
          ? parsed.shifts
          : [];
        return { initialized: true, shifts: list };
      }
    } catch {
      // fallback uninitialized
    }
    return { initialized: false, shifts: [] };
  };

  const writeServerDutyShifts = (shifts: Record<string, any>[]) => {
    fs.mkdirSync(systemConfigDir, { recursive: true });
    fs.writeFileSync(
      dutyShiftsFilePath,
      JSON.stringify(
        {
          updatedAt: new Date().toISOString(),
          shifts,
        },
        null,
        2
      ),
      'utf8'
    );
  };

  const sanitizeDutyShiftPayload = (body: Record<string, any>, forcedId?: string) => {
    const id = String(forcedId || body?.id || `SHIFT-${Date.now()}`)
      .trim()
      .slice(0, 80);
    const date = String(body?.date || body?.dutyDate || '')
      .trim()
      .slice(0, 20);
    const shiftName = String(body?.shiftName || '')
      .trim()
      .slice(0, 140);
    const roleGroup = String(body?.roleGroup || 'BQL_CANG').trim();
    const startTime = String(body?.startTime || '06:00')
      .trim()
      .slice(0, 10);
    const endTime = String(body?.endTime || '18:00')
      .trim()
      .slice(0, 10);
    const status = VALID_SHIFT_STATUSES.has(String(body?.status || ''))
      ? String(body.status)
      : 'SCHEDULED';
    const assigneeIds: string[] = Array.isArray(body?.assigneeIds)
      ? body.assigneeIds
          .slice(0, 30)
          .map((v: unknown) => String(v || '').trim().slice(0, 80))
          .filter(Boolean)
      : [];
    const assigneeNames: string[] = Array.isArray(body?.assigneeNames)
      ? body.assigneeNames
          .slice(0, 30)
          .map((v: unknown) => String(v || '').trim().slice(0, 140))
          .filter(Boolean)
      : [];

    if (!date) {
      return { error: 'Vui lòng chọn ngày trực.' };
    }
    if (!shiftName) {
      return { error: 'Vui lòng nhập tên ca trực.' };
    }
    if (!VALID_SHIFT_GROUPS.has(roleGroup)) {
      return { error: 'Nhóm lực lượng ca trực không hợp lệ.' };
    }
    const requiresPort = roleGroup === 'BQL_CANG' || roleGroup === 'BIEN_PHONG';
    const portId =
      requiresPort && (body?.portId === 'PORT-01' || body?.portId === 'PORT-02')
        ? String(body.portId)
        : undefined;
    if (requiresPort && !portId) {
      return { error: 'BQL Cảng và Biên phòng bắt buộc chọn bến phụ trách.' };
    }
    if (assigneeIds.length === 0) {
      return { error: 'Vui lòng chọn ít nhất 01 cán bộ trực ca.' };
    }

    const shift: Record<string, any> = {
      id,
      date,
      dutyDate: date,
      roleGroup,
      portId,
      shiftType: typeof body?.shiftType === 'string' ? body.shiftType.slice(0, 30) : 'MORNING',
      shiftName,
      startTime,
      endTime,
      assigneeIds,
      assigneeNames,
      officerId: String(body?.officerId || assigneeIds[0] || '').trim() || undefined,
      officerName: String(body?.officerName || assigneeNames[0] || '').trim() || undefined,
      portStaffId: roleGroup === 'BQL_CANG' ? String(body?.portStaffId || assigneeIds[0] || '').trim() || undefined : undefined,
      portStaffName: roleGroup === 'BQL_CANG' ? String(body?.portStaffName || assigneeNames[0] || '').trim() || undefined : undefined,
      phone: typeof body?.phone === 'string' && body.phone.trim() ? body.phone.trim().slice(0, 40) : undefined,
      handoverNote:
        typeof body?.handoverNote === 'string' && body.handoverNote.trim()
          ? body.handoverNote.trim().slice(0, 500)
          : undefined,
      status,
    };
    return { shift };
  };

  app.get('/api/system/duty-shifts', requireActiveSession, (_req: Request, res: Response) => {
    const data = readServerDutyShifts();
    return res.json({ success: true, initialized: data.initialized, shifts: data.shifts });
  });

  app.post(
    '/api/system/duty-shifts',
    dutyShiftRateLimiter,
    requireActiveSession,
    requireDutyShiftMutationRole,
    requireMutationCsrfCheck,
    (req: Request, res: Response) => {
      try {
        const result = sanitizeDutyShiftPayload(req.body || {});
        if (result.error || !result.shift) {
          return res.status(400).json({ success: false, message: result.error });
        }
        const { shifts } = readServerDutyShifts();
        const existingIdx = shifts.findIndex((s) => s.id === result.shift!.id);
        const nextShifts = [...shifts];
        if (existingIdx >= 0) nextShifts[existingIdx] = result.shift;
        else nextShifts.unshift(result.shift);
        const boundedShifts = nextShifts.slice(0, 1000);
        writeServerDutyShifts(boundedShifts);
        return res.status(201).json({ success: true, shift: result.shift, shifts: boundedShifts });
      } catch (err: any) {
        console.error('[DutyShifts] POST failed:', err?.message || err);
        return res.status(500).json({
          success: false,
          message: 'Không thể tạo ca trực trên máy chủ.',
        });
      }
    }
  );

  app.put(
    '/api/system/duty-shifts/:id',
    dutyShiftRateLimiter,
    requireActiveSession,
    requireDutyShiftMutationRole,
    requireMutationCsrfCheck,
    (req: Request, res: Response) => {
      try {
        const targetId = String(req.params.id || '').trim().slice(0, 80);
        if (!targetId) {
          return res.status(400).json({ success: false, message: 'Thiếu mã ca trực cần cập nhật.' });
        }
        const result = sanitizeDutyShiftPayload(req.body || {}, targetId);
        if (result.error || !result.shift) {
          return res.status(400).json({ success: false, message: result.error });
        }
        const { shifts } = readServerDutyShifts();
        const existingIdx = shifts.findIndex((s) => s.id === targetId);
        const nextShifts = [...shifts];
        if (existingIdx >= 0) nextShifts[existingIdx] = result.shift;
        else nextShifts.unshift(result.shift);
        const boundedShifts = nextShifts.slice(0, 1000);
        writeServerDutyShifts(boundedShifts);
        return res.json({ success: true, shift: result.shift, shifts: boundedShifts });
      } catch (err: any) {
        console.error('[DutyShifts] PUT failed:', err?.message || err);
        return res.status(500).json({
          success: false,
          message: 'Không thể cập nhật ca trực trên máy chủ.',
        });
      }
    }
  );

  app.delete(
    '/api/system/duty-shifts/:id',
    dutyShiftRateLimiter,
    requireActiveSession,
    requireDutyShiftMutationRole,
    requireMutationCsrfCheck,
    (req: Request, res: Response) => {
      try {
        const targetId = String(req.params.id || '').trim().slice(0, 80);
        if (!targetId) {
          return res.status(400).json({ success: false, message: 'Thiếu mã ca trực cần xóa.' });
        }
        const { shifts } = readServerDutyShifts();
        const nextShifts = shifts.filter((s) => s.id !== targetId);
        writeServerDutyShifts(nextShifts);
        return res.json({ success: true, deletedId: targetId, shifts: nextShifts });
      } catch (err: any) {
        console.error('[DutyShifts] DELETE failed:', err?.message || err);
        return res.status(500).json({
          success: false,
          message: 'Không thể xóa ca trực trên máy chủ.',
        });
      }
    }
  );

  app.use('/api/dossiers', requireActiveSession, requireMutationCsrfCheck);

  // 1. Thống kê toàn bộ thư mục hồ sơ đang lưu trên Server
  app.get('/api/dossiers', async (_req: Request, res: Response) => {
    try {
      const summary = await dossierStorage.listAllArchivedDossiers();
      return res.json({ success: true, ...summary });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Không thể đọc danh sách thư mục hồ sơ trên Server.',
      });
    }
  });

  // 2. Chi tiết thư mục & danh sách tệp của một hồ sơ theo Mã hồ sơ (VD: HS-2026-0001)
  app.get('/api/dossiers/:tripNumber', async (req: Request, res: Response) => {
    try {
      const details = await dossierStorage.getDossierArchiveDetails(req.params.tripNumber);
      return res.json({ success: true, dossier: details });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        error: err?.message || 'Mã hồ sơ không hợp lệ.',
      });
    }
  });

  // 3. Đọc bản ghi JSON hồ sơ chuyến đã lưu trên Server
  app.get('/api/dossiers/:tripNumber/snapshot', async (req: Request, res: Response) => {
    try {
      const snapshot = await dossierStorage.readDossierTripSnapshot(req.params.tripNumber);
      if (!snapshot) {
        return res.status(404).json({ success: false, error: 'DOSSIER_NOT_FOUND' });
      }
      return res.json({ success: true, snapshot });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        error: err?.message || 'Không thể đọc dữ liệu hồ sơ trên Server.',
      });
    }
  });

  // 4. Đồng bộ dữ liệu hồ sơ chuyến (JSON + thông tin lệnh cấp phép) vào thư mục <root>/<mã_hồ_sơ>/
  app.post('/api/dossiers/:tripNumber/sync', async (req: Request, res: Response) => {
    try {
      const { trip, incomingDossier, actorName } = req.body || {};
      if (!trip || typeof trip !== 'object') {
        return res.status(400).json({
          success: false,
          error: 'MISSING_TRIP_DATA',
          message: 'Thiếu dữ liệu hồ sơ chuyến để đồng bộ lên Server.',
        });
      }
      const authSession = (req as any).authSession;
      const details = await dossierStorage.syncTripArchive(req.params.tripNumber, {
        trip,
        incomingDossier: incomingDossier ?? null,
        actorEmail: authSession?.email,
        actorName: typeof actorName === 'string' && actorName.trim() ? actorName.trim() : authSession?.email,
      });
      return res.json({ success: true, dossier: details });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        error: err?.message || 'Không thể đồng bộ hồ sơ lên Server.',
      });
    }
  });

  // 5. Tải tệp giấy tờ (`giay-to`) hoặc lệnh cấp phép (`lenh-cap-phep`) lên thư mục hồ sơ trên Server
  app.post('/api/dossiers/:tripNumber/files', async (req: Request, res: Response) => {
    try {
      const {
        subFolder,
        fileName,
        contentBase64,
        mimeType,
        category,
        categoryName,
        docId,
        note,
        uploadedByName,
        overwriteSameName,
      } = req.body || {};

      if (typeof fileName !== 'string' || typeof contentBase64 !== 'string') {
        return res.status(400).json({
          success: false,
          error: 'INVALID_FILE_PAYLOAD',
          message: 'Thiếu tên tệp hoặc dữ liệu tệp tải lên.',
        });
      }

      const authSession = (req as any).authSession;
      const entry = await dossierStorage.saveDossierFile(
        req.params.tripNumber,
        typeof subFolder === 'string' ? subFolder : 'giay-to',
        {
          fileName,
          contentBase64,
          mimeType: typeof mimeType === 'string' ? mimeType : undefined,
          category: typeof category === 'string' ? category : undefined,
          categoryName: typeof categoryName === 'string' ? categoryName : undefined,
          docId: typeof docId === 'string' ? docId : undefined,
          note: typeof note === 'string' ? note : undefined,
          uploadedByName:
            typeof uploadedByName === 'string' && uploadedByName.trim()
              ? uploadedByName.trim()
              : authSession?.email,
          overwriteSameName: Boolean(overwriteSameName),
        }
      );

      return res.json({ success: true, file: entry });
    } catch (err: any) {
      if (err instanceof IssuedPermitLockedError) {
        return res.status(409).json({
          success: false,
          error: err.code,
          message: err.message,
        });
      }
      return res.status(400).json({
        success: false,
        error: err?.message || 'Không thể lưu tệp vào thư mục hồ sơ trên Server.',
      });
    }
  });

  // 5b. Sao chép tệp dùng lại từ hồ sơ nguồn sang thư mục hồ sơ hiện tại (mỗi hồ sơ giữ bản sao độc lập)
  app.post('/api/dossiers/:tripNumber/copy-file', async (req: Request, res: Response) => {
    try {
      const {
        sourceServerUrl,
        sourceTripNumber,
        sourceSubFolder,
        sourceFileName,
        targetSubFolder,
        fileName,
        category,
        categoryName,
        docId,
        note,
        uploadedByName,
        overwriteSameName,
      } = req.body || {};

      if (
        typeof sourceServerUrl !== 'string' &&
        (typeof sourceTripNumber !== 'string' || typeof sourceFileName !== 'string')
      ) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_COPY_PAYLOAD',
          message: 'Thiếu đường dẫn hoặc thông tin tệp nguồn để sao chép sang hồ sơ hiện tại.',
        });
      }

      const authSession = (req as any).authSession;
      const entry = await dossierStorage.copyDossierFile(req.params.tripNumber, {
        sourceServerUrl: typeof sourceServerUrl === 'string' ? sourceServerUrl : undefined,
        sourceTripNumber: typeof sourceTripNumber === 'string' ? sourceTripNumber : undefined,
        sourceSubFolder: typeof sourceSubFolder === 'string' ? sourceSubFolder : undefined,
        sourceFileName: typeof sourceFileName === 'string' ? sourceFileName : undefined,
        targetSubFolder: typeof targetSubFolder === 'string' ? targetSubFolder : 'giay-to',
        fileName: typeof fileName === 'string' ? fileName : undefined,
        category: typeof category === 'string' ? category : undefined,
        categoryName: typeof categoryName === 'string' ? categoryName : undefined,
        docId: typeof docId === 'string' ? docId : undefined,
        note: typeof note === 'string' ? note : undefined,
        uploadedByName:
          typeof uploadedByName === 'string' && uploadedByName.trim()
            ? uploadedByName.trim()
            : authSession?.email,
        overwriteSameName: Boolean(overwriteSameName),
      });

      if (!entry) {
        return res.status(404).json({
          success: false,
          error: 'FILE_NOT_FOUND',
          message: 'Tệp không còn trên máy chủ – vui lòng tải lại',
        });
      }

      return res.json({ success: true, file: entry });
    } catch (err: any) {
      if (err instanceof IssuedPermitLockedError) {
        return res.status(409).json({
          success: false,
          error: err.code,
          message: err.message,
        });
      }
      return res.status(400).json({
        success: false,
        error: err?.message || 'Không thể sao chép tệp sang thư mục hồ sơ hiện tại.',
        message: err?.message || 'Không thể sao chép tệp sang thư mục hồ sơ hiện tại.',
      });
    }
  });

  // 6. Đọc / tải tệp từ thư mục hồ sơ trên Server
  app.get('/api/dossiers/:tripNumber/files/:subFolder/:fileName', async (req: Request, res: Response) => {
    try {
      const result = await dossierStorage.readDossierFile(
        req.params.tripNumber,
        req.params.subFolder,
        req.params.fileName
      );
      if (!result) {
        return res.status(404).json({
          success: false,
          error: 'FILE_NOT_FOUND',
          message: 'Tệp không còn trên máy chủ – vui lòng tải lại',
        });
      }
      const asciiSafeName = result.storedFileName.replace(/[^A-Za-z0-9._-]/g, '_');
      const utf8EncodedName = encodeURIComponent(result.originalFileName);
      const dispositionType = result.isInlineSafe ? 'inline' : 'attachment';

      res.setHeader('Content-Type', result.mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Disposition',
        `${dispositionType}; filename="${asciiSafeName}"; filename*=UTF-8''${utf8EncodedName}`
      );
      return res.send(result.buffer);
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        error: err?.message || 'Đường dẫn tệp không hợp lệ.',
      });
    }
  });

  // 7. Xóa một tệp đã lưu trong thư mục hồ sơ trên Server (tự động từ chối nếu đang được hồ sơ khác dùng)
  app.delete('/api/dossiers/:tripNumber/files/:subFolder/:fileName', async (req: Request, res: Response) => {
    try {
      const removed = await dossierStorage.deleteDossierFile(
        req.params.tripNumber,
        req.params.subFolder,
        req.params.fileName
      );
      if (!removed) {
        return res.status(404).json({
          success: false,
          error: 'FILE_NOT_FOUND',
          message: 'Tệp không còn trên máy chủ – vui lòng tải lại',
        });
      }
      return res.json({ success: true });
    } catch (err: any) {
      if (err instanceof IssuedPermitLockedError) {
        return res.status(409).json({
          success: false,
          error: err.code,
          message: err.message,
        });
      }
      if (err instanceof FileReferencedByOtherDossierError) {
        return res.status(409).json({
          success: false,
          error: err.code,
          referencingDossiers: err.referencingDossiers,
          message: err.message,
        });
      }
      return res.status(400).json({
        success: false,
        error: err?.message || 'Không thể xóa tệp trên Server.',
      });
    }
  });

  // =========================================================================
  // SAO LƯU & KHÔI PHỤC DỮ LIỆU, HỒ SƠ TOÀN HỆ THỐNG (CHỈ QUẢN TRỊ HỆ THỐNG)
  // =========================================================================

  app.use(
    '/api/admin',
    (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    },
    adminBackupRateLimiter,
    requireActiveSession,
    requireSystemAdmin,
    requireMutationCsrfCheck
  );

  // 1. Danh sách các bản sao lưu trên Server + thống kê & cấu hình lịch tự động
  app.get('/api/admin/backups', async (_req: Request, res: Response) => {
    try {
      const [backupOverview, dossiersOverview] = await Promise.all([
        systemBackupService.listBackups(),
        dossierStorage.listAllArchivedDossiers(),
      ]);
      return res.json({
        success: true,
        ...backupOverview,
        dossiersSummary: {
          totalFolders: dossiersOverview.totalFolders,
          totalFiles: dossiersOverview.totalFiles,
          totalSizeBytes: dossiersOverview.totalSizeBytes,
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err?.message || 'Không thể tải danh sách bản sao lưu trên máy chủ.',
      });
    }
  });

  // 2. Tạo bản sao lưu trọn gói (.zip) gồm dữ liệu hệ thống + toàn bộ thư mục hồ sơ trên Server
  app.post('/api/admin/backups', async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).authSession as { email: string };
      const rawScope = String(req.body?.scope || 'FULL').trim().toUpperCase();
      const allowedScopes = new Set<BackupScope>([
        'FULL',
        'DATABASE_ONLY',
        'DOSSIERS_ONLY',
        'SELECTED_DOSSIERS',
      ]);
      if (!allowedScopes.has(rawScope as BackupScope)) {
        return res.status(400).json({
          success: false,
          message: 'Phạm vi sao lưu không hợp lệ.',
        });
      }

      const selectedTripNumbers = Array.isArray(req.body?.selectedTripNumbers)
        ? req.body.selectedTripNumbers
            .slice(0, 500)
            .map((v: unknown) => String(v || '').trim())
            .filter(Boolean)
        : undefined;

      if (rawScope === 'SELECTED_DOSSIERS' && (!selectedTripNumbers || selectedTripNumbers.length === 0)) {
        return res.status(400).json({
          success: false,
          message: 'Vui lòng chọn ít nhất 01 mã hồ sơ để sao lưu.',
        });
      }

      const actorName =
        typeof req.body?.actorName === 'string' && req.body.actorName.trim()
          ? req.body.actorName.trim().slice(0, 140)
          : authSession.email;

      const record = await systemBackupService.createBackupArchive({
        scope: rawScope as BackupScope,
        trigger: 'MANUAL',
        createdByEmail: authSession.email,
        createdByName: actorName,
        note: typeof req.body?.note === 'string' ? req.body.note : undefined,
        databaseSnapshot: req.body?.databaseSnapshot,
        selectedTripNumbers,
      });

      return res.status(201).json({
        success: true,
        backup: record,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err?.message || 'Không thể tạo gói sao lưu trên máy chủ.',
      });
    }
  });

  // 3. Tải tệp gói sao lưu .zip về máy quản trị viên
  app.get('/api/admin/backups/:backupId/download', async (req: Request, res: Response) => {
    try {
      const found = await systemBackupService.getBackupArchiveForDownload(req.params.backupId);
      if (!found) {
        return res.status(404).json({
          success: false,
          message: 'Không tìm thấy bản sao lưu trên máy chủ.',
        });
      }
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${found.record.fileName.replace(/["\\\r\n]/g, '_')}"`
      );
      res.setHeader('Content-Length', String(found.buffer.length));
      return res.send(found.buffer);
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        message: err?.message || 'Mã bản sao lưu không hợp lệ.',
      });
    }
  });

  // 4. Đọc bản dữ liệu JSON bên trong 1 gói sao lưu trên Server (phục vụ khôi phục dữ liệu)
  app.get('/api/admin/backups/:backupId/database', async (req: Request, res: Response) => {
    try {
      const found = await systemBackupService.readBackupDatabaseJson(req.params.backupId);
      if (!found) {
        return res.status(404).json({
          success: false,
          message: 'Không tìm thấy bản sao lưu trên máy chủ.',
        });
      }
      return res.json({
        success: true,
        backup: found.record,
        hasDatabaseSnapshot: Boolean(found.databaseJson),
        databaseJson: found.databaseJson,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        message: err?.message || 'Không thể đọc dữ liệu bên trong gói sao lưu.',
      });
    }
  });

  // 5. Khôi phục tệp hồ sơ & trả về dữ liệu hệ thống từ 1 bản sao lưu đã lưu trên Server
  app.post('/api/admin/backups/:backupId/restore', async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).authSession as { email: string };
      const actorName =
        typeof req.body?.actorName === 'string' && req.body.actorName.trim()
          ? req.body.actorName.trim().slice(0, 140)
          : authSession.email;

      const result = await systemBackupService.restoreFromStoredBackup(req.params.backupId, {
        actorEmail: authSession.email,
        actorName,
        overwriteExisting: Boolean(req.body?.overwriteExisting),
        restoreDossierFiles: req.body?.restoreDossierFiles !== false,
        restoreServerConfig: req.body?.restoreServerConfig !== false,
      });

      if (!result) {
        return res.status(404).json({
          success: false,
          message: 'Không tìm thấy bản sao lưu cần khôi phục trên máy chủ.',
        });
      }

      return res.json({
        success: true,
        result,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        message: err?.message || 'Không thể khôi phục từ bản sao lưu này.',
      });
    }
  });

  // 6. Tải lên tệp gói sao lưu .zip từ máy quản trị viên để khôi phục tệp hồ sơ & dữ liệu
  app.post(
    '/api/admin/backups/restore-upload',
    express.raw({
      type: ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'],
      limit: '150mb',
    }),
    async (req: Request, res: Response) => {
      try {
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          return res.status(400).json({
            success: false,
            message: 'Thiếu nội dung tệp gói sao lưu .zip tải lên.',
          });
        }
        const authSession = (req as any).authSession as { email: string };
        const overwriteExisting = String(req.query.overwriteExisting || 'false') === 'true';
        const restoreDossierFiles = String(req.query.restoreDossierFiles || 'true') !== 'false';
        const restoreServerConfig = String(req.query.restoreServerConfig || 'true') !== 'false';
        const actorName =
          typeof req.headers['x-actor-name'] === 'string' && req.headers['x-actor-name'].trim()
            ? decodeURIComponent(req.headers['x-actor-name'].trim()).slice(0, 140)
            : authSession.email;

        const result = await systemBackupService.restoreFromZipBuffer(req.body, {
          actorEmail: authSession.email,
          actorName,
          overwriteExisting,
          restoreDossierFiles,
          restoreServerConfig,
          createPreRestoreSnapshot: true,
        });

        return res.json({
          success: true,
          result,
        });
      } catch (err: any) {
        return res.status(400).json({
          success: false,
          message: err?.message || 'Không thể giải nén và khôi phục tệp sao lưu .zip đã tải lên.',
        });
      }
    }
  );

  // 7. Xóa bản sao lưu cũ trên Server
  app.delete('/api/admin/backups/:backupId', async (req: Request, res: Response) => {
    try {
      const removed = await systemBackupService.deleteBackup(req.params.backupId);
      if (!removed) {
        return res.status(404).json({
          success: false,
          message: 'Không tìm thấy bản sao lưu để xóa.',
        });
      }
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        message: err?.message || 'Không thể xóa bản sao lưu trên máy chủ.',
      });
    }
  });

  // 8. Cập nhật lịch sao lưu tự động định kỳ trên Server
  app.put('/api/admin/backups/schedule', async (req: Request, res: Response) => {
    try {
      const authSession = (req as any).authSession as { email: string };
      const saved = await systemBackupService.saveScheduleConfig(
        {
          enabled: Boolean(req.body?.enabled),
          frequency: req.body?.frequency === 'WEEKLY' ? 'WEEKLY' : 'DAILY',
          runHour: Number(req.body?.runHour ?? 2),
          retentionCount: Number(req.body?.retentionCount ?? 7),
        },
        authSession.email
      );
      return res.json({
        success: true,
        schedule: saved,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        message: err?.message || 'Không thể lưu cấu hình lịch sao lưu tự động.',
      });
    }
  });

  // 9. Tải gói .zip riêng lẻ cho 01 mã hồ sơ (toàn bộ giấy tờ, lệnh cấp phép và JSON hồ sơ)
  app.get('/api/admin/dossiers/:tripNumber/export-zip', async (req: Request, res: Response) => {
    try {
      const exported = await systemBackupService.exportSingleDossierZip(req.params.tripNumber);
      if (!exported) {
        return res.status(404).json({
          success: false,
          message: 'Chưa có thư mục hoặc tệp lưu trữ trên Server cho mã hồ sơ này.',
        });
      }
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${exported.fileName.replace(/["\\\r\n]/g, '_')}"`
      );
      res.setHeader('Content-Length', String(exported.buffer.length));
      return res.send(exported.buffer);
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        message: err?.message || 'Không thể xuất gói hồ sơ .zip.',
      });
    }
  });

  // Trả về 404 JSON cho các đường dẫn /api/* không tồn tại
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API_NOT_FOUND' });
  });

  // Development vs Production serving
  const enableStaticAndVite = options.enableStaticAndVite ?? true;
  if (enableStaticAndVite) {
    if (process.env.NODE_ENV !== 'production') {
      const hmrDisabled = process.env.DISABLE_HMR === 'true';
      let viteInstance: { middlewares: express.RequestHandler; close: () => Promise<void> } | null = null;
      const initVite = async () => {
        const { createServer: createViteServer } = await import('vite');
        const vite = await createViteServer({
          server: {
            middlewareMode: true,
            hmr: hmrDisabled ? false : options.httpServer ? { server: options.httpServer } : false,
            ws: !hmrDisabled && options.httpServer ? undefined : false,
          },
          appType: 'spa',
        });
        viteInstance = vite;
        (app as any).viteServer = vite;
        return vite;
      };

      if (options.deferViteInit) {
        const vitePromise = initVite().catch((err) => {
          console.error('[Server] Lỗi khởi tạo Vite middleware:', err);
          throw err;
        });
        (app as any).viteReadyPromise = vitePromise;
        app.use(async (req: Request, res: Response, next: NextFunction) => {
          try {
            const vite = viteInstance || (await vitePromise);
            return vite.middlewares(req, res, next);
          } catch (err) {
            return next(err);
          }
        });
      } else {
        const vite = await initVite();
        app.use(vite.middlewares);
      }
    } else {
      const distPath = path.resolve(__dirname, 'dist');
      const indexHtmlPath = path.join(distPath, 'index.html');
      if (!fs.existsSync(indexHtmlPath)) {
        console.warn('[Server] Cảnh báo: Chưa tìm thấy thư mục dist/index.html. Vui lòng chạy "npm run build" trước khi khởi động production.');
      }
      app.use(
        '/assets',
        express.static(path.join(distPath, 'assets'), {
          maxAge: '365d',
          immutable: true,
        })
      );
      app.use(
        express.static(distPath, {
          setHeaders(res, filePath) {
            if (filePath.endsWith('.html')) {
              res.setHeader('Cache-Control', 'no-cache, must-revalidate');
            }
          },
        })
      );
      app.get('*', (_req: Request, res: Response) => {
        if (!fs.existsSync(indexHtmlPath)) {
          return res.status(503).send(
            'Hệ thống chưa được build giao diện (thiếu dist/index.html). Quản trị viên vui lòng chạy "npm run build" trước khi khởi động server.'
          );
        }
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        return res.sendFile(indexHtmlPath);
      });
    }
  }

  return app;
}

function resolveListenPort(): number {
  const portFlagIdx = process.argv.indexOf('--port');
  if (portFlagIdx >= 0 && process.argv[portFlagIdx + 1]) {
    const cliPort = Number(process.argv[portFlagIdx + 1]);
    if (Number.isFinite(cliPort) && cliPort > 0) {
      return cliPort;
    }
  }
  const defaultAppPort =
    process.env.DEFAULT_APP_PORT && Number(process.env.DEFAULT_APP_PORT) > 0
      ? Number(process.env.DEFAULT_APP_PORT)
      : 3000;
  if (process.env.NODE_ENV !== 'production') {
    return defaultAppPort;
  }
  if (
    process.env.PORT &&
    Number(process.env.PORT) > 0 &&
    process.env.PORT !== process.env.NGINX_PORT
  ) {
    return Number(process.env.PORT);
  }
  return defaultAppPort;
}

export async function startServer() {
  const server = http.createServer();
  const app = await createApp({
    enableStaticAndVite: true,
    httpServer: server,
    deferViteInit: process.env.NODE_ENV !== 'production',
  });
  server.on('request', app);

  const PORT = resolveListenPort();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server Quản lý Cấp lệnh VR-SB đang chạy tại http://0.0.0.0:${PORT}`);
  });

  let shuttingDown = false;
  const handleShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Nhận tín hiệu ${signal}, đang đóng kết nối an toàn...`);
    const forceTimer = setTimeout(() => {
      process.exit(0);
    }, 3_000);
    forceTimer.unref();

    const viteServer = (app as any).viteServer as { close?: () => Promise<void> } | undefined;
    Promise.resolve(viteServer?.close?.())
      .catch(() => {})
      .finally(() => {
        server.closeAllConnections?.();
        server.close(() => {
          clearTimeout(forceTimer);
          process.exit(0);
        });
      });
  };

  process.once('SIGTERM', () => handleShutdown('SIGTERM'));
  process.once('SIGINT', () => handleShutdown('SIGINT'));

  return server;
}

const isDirectExecution =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;

if (isDirectExecution) {
  startServer().catch((err) => {
    console.error('Khởi động server thất bại:', err);
    process.exit(1);
  });
}
