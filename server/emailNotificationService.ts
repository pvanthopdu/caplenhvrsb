/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';

export interface ServerEmailNotificationConfig {
  enabled: boolean;
  portDirectorEmails: string;
  deptHeadEmails: string;
  nextStageExtraEmails: string;
  updatedAt?: string | null;
  updatedByEmail?: string;
}

export type DossierEmailStage =
  | 'NEW_DOSSIER_TO_PORT'
  | 'PORT_APPROVED_TO_DEPT'
  | 'RESUBMITTED_TO_DEPT'
  | 'PORT_RETURNED_TO_CAPTAIN'
  | 'PORT_REJECTED_TO_CAPTAIN';

export interface EmailDispatchLogEntry {
  id: string;
  timestamp: string;
  tripNumber: string;
  stage: DossierEmailStage | 'TEST';
  subject: string;
  recipients: string[];
  status: 'SENT' | 'PENDING_SMTP_CONFIG' | 'SKIPPED_DISABLED' | 'NO_RECIPIENTS' | 'FAILED';
  messageId?: string;
  error?: string;
  triggeredByEmail?: string;
}

export type DirectoryNotificationRole =
  | 'PORT_STAFF'
  | 'OFFICER'
  | 'DEPT_HEAD'
  | 'PORT_DIRECTOR';

export interface EmailRecipientDirectoryEntry {
  email: string;
  role: DirectoryNotificationRole;
  assignedPortId?: string;
  assignedPortIds?: string[];
  isPortDirector?: boolean;
}

export interface RoleDirectorySnapshot {
  entries: EmailRecipientDirectoryEntry[];
  updatedAt: string | null;
  updatedByEmail?: string;
}

export interface DossierEmailNotificationPayload {
  tripNumber: string;
  vesselName: string;
  vesselRegNumber: string;
  routeName: string;
  departurePortId?: string;
  departurePortName: string;
  arrivalPortName: string;
  scheduledDepartureTime: string;
  passengerCount: number;
  cargoTons: number;
  captainName: string;
  declarantName: string;
  stage: DossierEmailStage;
  isResubmission?: boolean;
  noticeNumber?: string;
  returnReason?: string;
  returnScopeLabel?: string;
  inspectorName?: string;
  extraRecipients?: string[];
  triggeredByEmail?: string;
  appUrl?: string;
}

const STRICT_EMAIL_REGEX = /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/;
const MAX_LOG_ENTRIES = 200;
const MAX_DIRECTORY_ENTRIES = 200;
const ALLOWED_DIRECTORY_ROLES = new Set<DirectoryNotificationRole>([
  'PORT_STAFF',
  'OFFICER',
  'DEPT_HEAD',
  'PORT_DIRECTOR',
]);
const PORT_ID_REGEX = /^PORT-[A-Za-z0-9_\-]{1,58}$/;

export function normalizeAssignedPortId(raw: unknown): string {
  const cleaned = sanitizeSingleLine(raw, 64);
  if (!cleaned) return '';
  if (cleaned === 'ALL') return 'ALL';
  if (PORT_ID_REGEX.test(cleaned)) {
    return cleaned;
  }
  return '';
}

export function normalizeAssignedPortIds(raw: unknown, fallbackPortId?: unknown): string[] {
  const list: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const normalized = normalizeAssignedPortId(item);
      if (normalized && normalized !== 'ALL' && !list.includes(normalized)) {
        list.push(normalized);
      }
      if (list.length >= 20) break;
    }
  }
  if (list.length === 0) {
    const fb = normalizeAssignedPortId(fallbackPortId);
    if (fb && fb !== 'ALL') {
      list.push(fb);
    }
  }
  return list;
}

export function isPortDirectorMetadata(fields: {
  fullName?: unknown;
  department?: unknown;
  notes?: unknown;
}): boolean {
  const desc = `${fields.fullName || ''} ${fields.department || ''} ${fields.notes || ''}`.toLowerCase();
  return desc.includes('giám đốc') && (desc.includes('cảng') || desc.includes('bql'));
}

export function sanitizeRoleDirectoryEntries(raw: unknown): EmailRecipientDirectoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const byEmail = new Map<string, EmailRecipientDirectoryEntry>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const email = sanitizeSingleLine(obj.email, 160).toLowerCase();
    if (!email || !STRICT_EMAIL_REGEX.test(email)) continue;
    const rawRole = sanitizeSingleLine(obj.role, 32).toUpperCase() as DirectoryNotificationRole;
    if (!ALLOWED_DIRECTORY_ROLES.has(rawRole)) continue;
    const assignedPortIds = normalizeAssignedPortIds(obj.assignedPortIds, obj.assignedPortId);
    const assignedPortId = assignedPortIds[0] || normalizeAssignedPortId(obj.assignedPortId);
    const isPortDirector = Boolean(obj.isPortDirector) || rawRole === 'PORT_DIRECTOR';
    byEmail.set(email, {
      email,
      role: rawRole,
      assignedPortId,
      ...(assignedPortIds.length > 0 ? { assignedPortIds } : {}),
      isPortDirector,
    });
    if (byEmail.size >= MAX_DIRECTORY_ENTRIES) break;
  }
  return Array.from(byEmail.values());
}

export const DEFAULT_SERVER_EMAIL_CONFIG: ServerEmailNotificationConfig = {
  enabled: true,
  portDirectorEmails: '',
  deptHeadEmails: 'hanh.atgtqn@gmail.com',
  nextStageExtraEmails: '',
  updatedAt: null,
};

function sanitizeSingleLine(value: unknown, maxLen: number): string {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function parseValidEmailList(raw: unknown): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw)
    ? raw.map((item) => String(item ?? ''))
    : String(raw).split(/[,;\s]+/);

  const unique = new Set<string>();
  for (const item of items) {
    const cleaned = item.replace(/[\r\n]/g, '').trim().toLowerCase();
    if (cleaned.length >= 5 && cleaned.length <= 160 && STRICT_EMAIL_REGEX.test(cleaned)) {
      unique.add(cleaned);
    }
  }
  return Array.from(unique);
}

const DEFAULT_GMAIL_SMTP_HOST = 'smtp.gmail.com';
const DEFAULT_GMAIL_SMTP_PORT = 465;
const DEFAULT_GMAIL_SENDER_EMAIL = 'hanh.atgtqn@gmail.com';

export class EmailNotificationService {
  private readonly configDir: string;
  private readonly configFilePath: string;
  private readonly logFilePath: string;
  private readonly directoryFilePath: string;

  constructor(systemConfigDir: string) {
    this.configDir = systemConfigDir;
    this.configFilePath = path.join(systemConfigDir, 'email-notification-config.json');
    this.logFilePath = path.join(systemConfigDir, 'email-dispatch-log.json');
    this.directoryFilePath = path.join(systemConfigDir, 'email-recipient-directory.json');
  }

  public getSmtpSettings() {
    const host = (process.env.SMTP_HOST || DEFAULT_GMAIL_SMTP_HOST).trim();
    const port = Number(process.env.SMTP_PORT) || DEFAULT_GMAIL_SMTP_PORT;
    const secure =
      process.env.SMTP_SECURE !== undefined && process.env.SMTP_SECURE.trim() !== ''
        ? String(process.env.SMTP_SECURE).trim().toLowerCase() === 'true'
        : port === 465;
    const user = (
      process.env.SMTP_USER ||
      process.env.GMAIL_USER ||
      DEFAULT_GMAIL_SENDER_EMAIL
    ).trim();
    const pass = (process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || '')
      .replace(/\s+/g, '')
      .trim();

    const defaultDisplayName = 'Sở Xây dựng Quảng Ngãi - Cấp phép VR-SB';
    const rawFrom = sanitizeSingleLine(process.env.SMTP_FROM || '', 200);
    const isGmailTransport =
      host.toLowerCase().includes('gmail.com') || user.toLowerCase().endsWith('@gmail.com');

    let from = `"${defaultDisplayName}" <${user}>`;
    if (rawFrom) {
      const angleMatch = rawFrom.match(/^(.*?)<([^<>]+)>$/);
      if (angleMatch) {
        const displayName = angleMatch[1].replace(/^["'\s]+|["'\s]+$/g, '') || defaultDisplayName;
        const configuredAddr = angleMatch[2].trim().toLowerCase();
        // Khi gửi qua Gmail SMTP, ép địa chỉ From trùng đúng SMTP_USER để tránh lệch SPF/DKIM/DMARC
        const effectiveAddr =
          isGmailTransport || !STRICT_EMAIL_REGEX.test(configuredAddr) ? user : configuredAddr;
        from = `"${displayName}" <${effectiveAddr}>`;
      } else if (STRICT_EMAIL_REGEX.test(rawFrom.toLowerCase())) {
        from = isGmailTransport ? `"${defaultDisplayName}" <${user}>` : rawFrom;
      } else {
        const cleanName = rawFrom.replace(/["<>]/g, '').trim() || defaultDisplayName;
        from = `"${cleanName}" <${user}>`;
      }
    }

    const rawReplyTo = sanitizeSingleLine(process.env.SMTP_REPLY_TO || '', 160).toLowerCase();
    const replyTo = STRICT_EMAIL_REGEX.test(rawReplyTo) ? rawReplyTo : user;
    const configured = Boolean(host && user && pass);
    return { configured, host, port, secure, user, pass, from, replyTo };
  }

  public readConfig(): ServerEmailNotificationConfig {
    try {
      if (fs.existsSync(this.configFilePath)) {
        const raw = fs.readFileSync(this.configFilePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<ServerEmailNotificationConfig>;
        return {
          enabled: parsed.enabled !== false,
          portDirectorEmails: parseValidEmailList(parsed.portDirectorEmails).join(', '),
          deptHeadEmails: parseValidEmailList(
            parsed.deptHeadEmails !== undefined
              ? parsed.deptHeadEmails
              : DEFAULT_SERVER_EMAIL_CONFIG.deptHeadEmails
          ).join(', '),
          nextStageExtraEmails: parseValidEmailList(parsed.nextStageExtraEmails).join(', '),
          updatedAt: parsed.updatedAt ?? null,
          updatedByEmail: parsed.updatedByEmail,
        };
      }
    } catch {
      // fallback default
    }
    return { ...DEFAULT_SERVER_EMAIL_CONFIG };
  }

  public saveConfig(
    input: {
      enabled?: boolean;
      portDirectorEmails?: string;
      deptHeadEmails?: string;
      nextStageExtraEmails?: string;
    },
    updatedByEmail: string
  ): ServerEmailNotificationConfig {
    const validateField = (raw: string | undefined, label: string): string => {
      const trimmed = (raw || '').trim();
      if (!trimmed) return '';
      const tokens = trimmed
        .split(/[,;]+/)
        .map((t) => t.trim())
        .filter(Boolean);
      const invalid = tokens.filter((t) => !STRICT_EMAIL_REGEX.test(t));
      if (invalid.length > 0) {
        throw new Error(`${label} chứa địa chỉ không hợp lệ: ${invalid.join(', ')}`);
      }
      return Array.from(new Set(tokens.map((t) => t.toLowerCase()))).join(', ');
    };

    const payload: ServerEmailNotificationConfig = {
      enabled: input.enabled !== false,
      portDirectorEmails: validateField(input.portDirectorEmails, 'Email Giám đốc Ban Quản lý cảng'),
      deptHeadEmails: validateField(input.deptHeadEmails, 'Email Trưởng phòng An toàn giao thông'),
      nextStageExtraEmails: validateField(
        input.nextStageExtraEmails,
        'Email bổ sung nhóm xử lý tiếp theo'
      ),
      updatedAt: new Date().toISOString(),
      updatedByEmail: sanitizeSingleLine(updatedByEmail, 160).toLowerCase(),
    };

    fs.mkdirSync(this.configDir, { recursive: true });
    fs.writeFileSync(this.configFilePath, JSON.stringify(payload, null, 2), 'utf8');
    return payload;
  }

  public readRecentLogs(limit = 30): EmailDispatchLogEntry[] {
    try {
      if (fs.existsSync(this.logFilePath)) {
        const raw = fs.readFileSync(this.logFilePath, 'utf8');
        const parsed = JSON.parse(raw) as { logs?: EmailDispatchLogEntry[] } | EmailDispatchLogEntry[];
        const list = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.logs)
          ? parsed.logs
          : [];
        return list.slice(0, Math.max(1, Math.min(200, limit)));
      }
    } catch {
      // ignore malformed log file
    }
    return [];
  }

  private appendLog(entry: EmailDispatchLogEntry): void {
    try {
      const existing = this.readRecentLogs(MAX_LOG_ENTRIES);
      const next = [entry, ...existing].slice(0, MAX_LOG_ENTRIES);
      fs.mkdirSync(this.configDir, { recursive: true });
      fs.writeFileSync(
        this.logFilePath,
        JSON.stringify({ updatedAt: new Date().toISOString(), logs: next }, null, 2),
        'utf8'
      );
    } catch (err) {
      console.warn('[EmailNotification] Không thể ghi nhật ký gửi email:', err);
    }
  }

  public readRoleDirectory(): RoleDirectorySnapshot {
    try {
      if (fs.existsSync(this.directoryFilePath)) {
        const raw = fs.readFileSync(this.directoryFilePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<RoleDirectorySnapshot>;
        return {
          entries: sanitizeRoleDirectoryEntries(parsed?.entries),
          updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
          updatedByEmail:
            typeof parsed?.updatedByEmail === 'string' ? parsed.updatedByEmail : undefined,
        };
      }
    } catch {
      // ignore malformed directory file
    }
    return { entries: [], updatedAt: null };
  }

  public saveRoleDirectory(
    rawEntries: unknown,
    updatedByEmail: string
  ): RoleDirectorySnapshot {
    const snapshot: RoleDirectorySnapshot = {
      entries: sanitizeRoleDirectoryEntries(rawEntries),
      updatedAt: new Date().toISOString(),
      updatedByEmail: sanitizeSingleLine(updatedByEmail, 160).toLowerCase(),
    };
    fs.mkdirSync(this.configDir, { recursive: true });
    fs.writeFileSync(this.directoryFilePath, JSON.stringify(snapshot, null, 2), 'utf8');
    return snapshot;
  }

  public upsertRoleDirectoryAccount(account: {
    email: string;
    role: string;
    status?: string;
    assignedPortId?: string;
    assignedPortIds?: string[];
    fullName?: string;
    department?: string;
    notes?: string;
  }): RoleDirectorySnapshot {
    const email = sanitizeSingleLine(account.email, 160).toLowerCase();
    const current = this.readRoleDirectory();
    if (!email || !STRICT_EMAIL_REGEX.test(email)) {
      return current;
    }

    const byEmail = new Map<string, EmailRecipientDirectoryEntry>();
    current.entries.forEach((entry) => byEmail.set(entry.email, entry));

    const status = sanitizeSingleLine(account.status || 'ACTIVE', 20).toUpperCase();
    const roleUpper = sanitizeSingleLine(account.role, 32).toUpperCase();
    const isPortDirector = isPortDirectorMetadata(account);
    const normalizedPortIds = normalizeAssignedPortIds(account.assignedPortIds, account.assignedPortId);
    const normalizedPortId = normalizedPortIds[0] || normalizeAssignedPortId(account.assignedPortId);

    if (status === 'LOCKED') {
      byEmail.delete(email);
    } else if (
      roleUpper === 'PORT_STAFF' ||
      roleUpper === 'OFFICER' ||
      roleUpper === 'DEPT_HEAD'
    ) {
      byEmail.set(email, {
        email,
        role: roleUpper as DirectoryNotificationRole,
        assignedPortId: normalizedPortId,
        ...(normalizedPortIds.length > 0 ? { assignedPortIds: normalizedPortIds } : {}),
        isPortDirector,
      });
    } else if (isPortDirector && roleUpper !== 'UNASSIGNED') {
      byEmail.set(email, {
        email,
        role: 'PORT_DIRECTOR',
        assignedPortId: normalizedPortId,
        ...(normalizedPortIds.length > 0 ? { assignedPortIds: normalizedPortIds } : {}),
        isPortDirector: true,
      });
    } else {
      byEmail.delete(email);
    }

    return this.saveRoleDirectory(Array.from(byEmail.values()), email);
  }

  public getRoleDirectorySummary(entriesOverride?: EmailRecipientDirectoryEntry[]) {
    const snapshot = this.readRoleDirectory();
    const entries = entriesOverride ?? snapshot.entries;
    const portStaffEmails = entries.filter((e) => e.role === 'PORT_STAFF').map((e) => e.email);
    const officerEmails = entries.filter((e) => e.role === 'OFFICER').map((e) => e.email);
    const deptHeadEmails = entries.filter((e) => e.role === 'DEPT_HEAD').map((e) => e.email);
    const portDirectorEmails = entries
      .filter((e) => e.isPortDirector || e.role === 'PORT_DIRECTOR')
      .map((e) => e.email);
    return {
      total: entries.length,
      portStaffCount: portStaffEmails.length,
      officerCount: officerEmails.length,
      deptHeadCount: deptHeadEmails.length,
      portDirectorCount: portDirectorEmails.length,
      portStaffEmails,
      officerEmails,
      deptHeadEmails,
      updatedAt: snapshot.updatedAt,
    };
  }

  public resolveRoleRecipientsForStage(
    stage: DossierEmailStage,
    _departurePortId: string,
    entries: EmailRecipientDirectoryEntry[]
  ): string[] {
    const matched = new Set<string>();

    for (const entry of entries) {
      if (stage === 'NEW_DOSSIER_TO_PORT') {
        // Khi Chủ tàu nộp hồ sơ: gửi toàn bộ nhóm tài khoản Ban Quản lý cảng (PORT_STAFF), Giám đốc BQL cảng và Trưởng phòng ATGT (DEPT_HEAD)
        if (
          entry.role === 'PORT_STAFF' ||
          entry.role === 'DEPT_HEAD' ||
          entry.isPortDirector ||
          entry.role === 'PORT_DIRECTOR'
        ) {
          matched.add(entry.email);
        }
      } else if (stage === 'PORT_APPROVED_TO_DEPT' || stage === 'RESUBMITTED_TO_DEPT') {
        // Khi Ban Quản lý cảng gửi lên Sở: gửi toàn bộ nhóm Chuyên viên (OFFICER) và Trưởng phòng ATGT (DEPT_HEAD)
        if (entry.role === 'OFFICER' || entry.role === 'DEPT_HEAD') {
          matched.add(entry.email);
        }
      }
    }

    return Array.from(matched);
  }

  public getStatusAndConfig() {
    const smtp = this.getSmtpSettings();
    return {
      config: this.readConfig(),
      smtpConfigured: smtp.configured,
      smtpHost: smtp.host,
      smtpFrom: smtp.from,
      recentLogs: this.readRecentLogs(25),
      directorySummary: this.getRoleDirectorySummary(),
    };
  }

  private async dispatchViaSmtp(params: {
    recipients: string[];
    subject: string;
    text: string;
    html: string;
    replyTo?: string;
  }): Promise<{
    status: EmailDispatchLogEntry['status'];
    messageId?: string;
    error?: string;
  }> {
    const smtp = this.getSmtpSettings();
    if (!smtp.configured) {
      return {
        status: 'PENDING_SMTP_CONFIG',
        error: `Máy chủ chưa cấu hình Mật khẩu ứng dụng Gmail (SMTP_PASS / GMAIL_APP_PASSWORD) cho tài khoản ${smtp.user}. Đã ghi nhận hàng đợi thông báo.`,
      };
    }

    const uniqueRecipients = parseValidEmailList(params.recipients);
    if (uniqueRecipients.length === 0) {
      return {
        status: 'NO_RECIPIENTS',
        error: 'Không có địa chỉ email người nhận hợp lệ.',
      };
    }

    const effectiveReplyTo =
      params.replyTo && STRICT_EMAIL_REGEX.test(params.replyTo.trim().toLowerCase())
        ? params.replyTo.trim().toLowerCase()
        : smtp.replyTo;

    const transporter = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      pool: true,
      maxConnections: 1,
      maxMessages: Math.max(20, uniqueRecipients.length + 5),
      auth: {
        user: smtp.user,
        pass: smtp.pass,
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });

    const sentMessageIds: string[] = [];
    const failedList: string[] = [];

    try {
      // Gửi tách riêng từng người nhận (1 địa chỉ/trường To) trên cùng 1 kết nối SMTP pool
      // giúp giảm mạnh nguy cơ bị bộ lọc Gmail/Spam đánh dấu là thư gửi hàng loạt và bảo mật danh sách người nhận.
      for (const recipient of uniqueRecipients) {
        try {
          const info = await transporter.sendMail({
            from: smtp.from,
            to: recipient,
            replyTo: effectiveReplyTo,
            subject: params.subject,
            text: params.text,
            html: params.html,
            headers: {
              'Content-Language': 'vi',
              'X-Auto-Response-Suppress': 'OOF, AutoReply',
            },
          });
          if (info.messageId) {
            sentMessageIds.push(info.messageId);
          }
        } catch (singleErr: any) {
          console.error(
            `[EmailNotification] SMTP send failed for ${recipient}:`,
            singleErr?.message || singleErr
          );
          failedList.push(
            `${recipient} (${sanitizeSingleLine(singleErr?.message || 'Lỗi SMTP', 80)})`
          );
        }
      }

      if (sentMessageIds.length > 0) {
        return {
          status: 'SENT',
          messageId: sentMessageIds[0],
          ...(failedList.length > 0
            ? {
                error: sanitizeSingleLine(
                  `Đã gửi ${sentMessageIds.length}/${uniqueRecipients.length} người nhận. Lỗi: ${failedList.join('; ')}`,
                  260
                ),
              }
            : {}),
        };
      }

      return {
        status: 'FAILED',
        error: sanitizeSingleLine(
          failedList[0] || 'Lỗi kết nối máy chủ gửi mail SMTP.',
          260
        ),
      };
    } catch (err: any) {
      console.error('[EmailNotification] SMTP send failed:', err?.message || err);
      return {
        status: 'FAILED',
        error: sanitizeSingleLine(err?.message || 'Lỗi kết nối máy chủ gửi mail SMTP.', 260),
      };
    } finally {
      try {
        transporter.close();
      } catch {
        // ignore transport close error
      }
    }
  }

  public async sendDossierNotification(
    payload: DossierEmailNotificationPayload,
    options?: {
      remoteConfig?: Partial<ServerEmailNotificationConfig>;
      remoteDirectory?: EmailRecipientDirectoryEntry[];
    }
  ): Promise<EmailDispatchLogEntry> {
    const localConfig = this.readConfig();
    const remoteConfig = options?.remoteConfig;
    const hasLocalSavedConfig = Boolean(localConfig.updatedAt);

    // Hợp nhất cấu hình máy chủ cục bộ với cấu hình đồng bộ từ Firestore (đảm bảo Cloud Run cold-start vẫn giữ đủ cấu hình)
    const config: ServerEmailNotificationConfig = {
      enabled:
        hasLocalSavedConfig
          ? localConfig.enabled
          : remoteConfig?.enabled !== undefined
          ? remoteConfig.enabled !== false
          : localConfig.enabled,
      portDirectorEmails: parseValidEmailList([
        ...parseValidEmailList(localConfig.portDirectorEmails),
        ...parseValidEmailList(remoteConfig?.portDirectorEmails),
      ]).join(', '),
      deptHeadEmails: parseValidEmailList([
        ...parseValidEmailList(localConfig.deptHeadEmails),
        ...parseValidEmailList(remoteConfig?.deptHeadEmails),
      ]).join(', '),
      nextStageExtraEmails: parseValidEmailList([
        ...parseValidEmailList(localConfig.nextStageExtraEmails),
        ...parseValidEmailList(remoteConfig?.nextStageExtraEmails),
      ]).join(', '),
      updatedAt: localConfig.updatedAt || remoteConfig?.updatedAt || null,
      updatedByEmail: localConfig.updatedByEmail || remoteConfig?.updatedByEmail,
    };

    // Hợp nhất danh bạ email theo vai trò từ server cục bộ + Firestore shared_state/config
    const mergedDirectoryMap = new Map<string, EmailRecipientDirectoryEntry>();
    this.readRoleDirectory().entries.forEach((entry) => mergedDirectoryMap.set(entry.email, entry));
    sanitizeRoleDirectoryEntries(options?.remoteDirectory).forEach((entry) =>
      mergedDirectoryMap.set(entry.email, entry)
    );
    const mergedDirectory = Array.from(mergedDirectoryMap.values());

    const tripNumber = sanitizeSingleLine(payload.tripNumber, 80) || 'HỒ SƠ MỚI';
    const vesselName = sanitizeSingleLine(payload.vesselName, 140) || 'Phương tiện VR-SB';
    const vesselRegNumber = sanitizeSingleLine(payload.vesselRegNumber, 60);
    const routeName = sanitizeSingleLine(payload.routeName, 160);
    const departurePortId = normalizeAssignedPortId(payload.departurePortId);
    const departurePortName = sanitizeSingleLine(payload.departurePortName, 140);
    const arrivalPortName = sanitizeSingleLine(payload.arrivalPortName, 140);
    const scheduledDepartureTime = sanitizeSingleLine(payload.scheduledDepartureTime, 60);
    const captainName = sanitizeSingleLine(payload.captainName, 140);
    const declarantName = sanitizeSingleLine(payload.declarantName, 140);
    const noticeNumber = sanitizeSingleLine(payload.noticeNumber, 80);
    const returnReason = sanitizeSingleLine(payload.returnReason, 600);
    const returnScopeLabel = sanitizeSingleLine(payload.returnScopeLabel, 180);
    const inspectorName = sanitizeSingleLine(payload.inspectorName, 140);
    const passengerCount = Math.max(0, Math.floor(Number(payload.passengerCount) || 0));
    const cargoTons = Math.max(0, Number(payload.cargoTons) || 0);
    const appUrl = sanitizeSingleLine(payload.appUrl || process.env.APP_URL || '', 260);
    const isReturnToCaptain =
      payload.stage === 'PORT_RETURNED_TO_CAPTAIN' || payload.stage === 'PORT_REJECTED_TO_CAPTAIN';

    const stageLabel =
      payload.stage === 'PORT_RETURNED_TO_CAPTAIN'
        ? 'Ban Quản lý cảng kiểm tra thực tế KHÔNG ĐẠT — Trả lại hồ sơ cho Chủ tàu/Thuyền trưởng khắc phục và nộp lại'
        : payload.stage === 'PORT_REJECTED_TO_CAPTAIN'
        ? 'Ban Quản lý cảng kết luận KHÔNG CHẤP THUẬN (Đóng hồ sơ) — Phương tiện chưa đủ điều kiện an toàn rời cảng'
        : payload.stage === 'PORT_APPROVED_TO_DEPT'
        ? 'Ban Quản lý cảng đã xác nhận đạt điều kiện an toàn — Chuyển Phòng An toàn giao thông (Sở Xây dựng) xử lý'
        : payload.stage === 'RESUBMITTED_TO_DEPT'
        ? 'Chủ tàu nộp lại hồ sơ — Chuyển Chuyên viên Phòng An toàn giao thông tiếp tục xử lý'
        : payload.isResubmission
        ? 'Chủ tàu bổ sung và nộp lại hồ sơ — Chờ Ban Quản lý cảng kiểm tra tại bến'
        : 'Hồ sơ đề nghị cấp phép rời cảng mới — Chờ Ban Quản lý cảng kiểm tra & Trưởng phòng ATGT theo dõi';

    const subject =
      payload.stage === 'PORT_RETURNED_TO_CAPTAIN'
        ? `Thông báo trả lại hồ sơ ${tripNumber} — Tàu ${vesselName}${vesselRegNumber ? ` (${vesselRegNumber})` : ''} cần khắc phục`
        : payload.stage === 'PORT_REJECTED_TO_CAPTAIN'
        ? `Thông báo không chấp thuận hồ sơ ${tripNumber} — Tàu ${vesselName}${vesselRegNumber ? ` (${vesselRegNumber})` : ''}`
        : payload.stage === 'PORT_APPROVED_TO_DEPT'
        ? `Chuyển Sở Xây dựng xử lý hồ sơ ${tripNumber} — Tàu ${vesselName}${vesselRegNumber ? ` (${vesselRegNumber})` : ''}`
        : `Thông báo hồ sơ VR-SB ${tripNumber} — Tàu ${vesselName}${vesselRegNumber ? ` (${vesselRegNumber})` : ''} chờ xử lý`;

    const roleMatchedRecipients = this.resolveRoleRecipientsForStage(
      payload.stage,
      departurePortId,
      mergedDirectory
    );

    // Định tuyến email chính xác theo từng bước:
    // - Trả hồ sơ về Chủ tàu: Chủ tàu/Thuyền trưởng + Giám đốc BQL cảng (nếu cấu hình).
    // - Chủ tàu nộp mới (NEW_DOSSIER_TO_PORT): Nhóm BQL Cảng (theo bến) + Giám đốc BQL Cảng + Trưởng phòng ATGT + bổ sung.
    // - BQL Cảng chuyển/gửi lại Sở (PORT_APPROVED_TO_DEPT / RESUBMITTED_TO_DEPT): Nhóm Chuyên viên (OFFICER) + Trưởng phòng ATGT (DEPT_HEAD) + bổ sung.
    const recipients = isReturnToCaptain
      ? parseValidEmailList([
          ...(payload.extraRecipients || []),
          ...parseValidEmailList(config.portDirectorEmails),
        ])
      : payload.stage === 'NEW_DOSSIER_TO_PORT'
      ? parseValidEmailList([
          ...roleMatchedRecipients,
          ...parseValidEmailList(config.portDirectorEmails),
          ...parseValidEmailList(config.deptHeadEmails),
          ...parseValidEmailList(config.nextStageExtraEmails),
          ...(payload.extraRecipients || []),
        ])
      : parseValidEmailList([
          ...roleMatchedRecipients,
          ...parseValidEmailList(config.deptHeadEmails),
          ...parseValidEmailList(config.nextStageExtraEmails),
          ...(payload.extraRecipients || []),
        ]);

    const nowIso = new Date().toISOString();
    const baseLog: Omit<EmailDispatchLogEntry, 'status'> = {
      id: `MAIL-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
      timestamp: nowIso,
      tripNumber,
      stage: payload.stage,
      subject,
      recipients,
      triggeredByEmail: sanitizeSingleLine(payload.triggeredByEmail, 160).toLowerCase(),
    };

    if (!config.enabled) {
      const entry: EmailDispatchLogEntry = {
        ...baseLog,
        status: 'SKIPPED_DISABLED',
      };
      this.appendLog(entry);
      return entry;
    }

    if (recipients.length === 0) {
      const entry: EmailDispatchLogEntry = {
        ...baseLog,
        status: 'NO_RECIPIENTS',
        error: isReturnToCaptain
          ? 'Tài khoản Chủ tàu chưa có địa chỉ email. Vui lòng nhập email Chủ tàu hoặc cập nhật trong Quản trị tài khoản.'
          : 'Chưa có địa chỉ email người nhận nào (hãy cấu hình Email Giám đốc BQL cảng / Trưởng phòng ATGT trong Quản trị hệ thống).',
      };
      this.appendLog(entry);
      return entry;
    }

    const textLines = [
      'HỆ THỐNG QUẢN LÝ CẤP LỆNH VÀO/RA CẢNG BẾN TNĐ (VR-SB) — SỞ XÂY DỰNG TỈNH QUẢNG NGÃI',
      '------------------------------------------------------------------',
      `Thông báo: ${stageLabel}`,
      `Mã hồ sơ: ${tripNumber}`,
      noticeNumber ? `Số Thông báo chấp thuận BQL: ${noticeNumber}` : '',
      isReturnToCaptain && returnScopeLabel ? `Phạm vi cần khắc phục: ${returnScopeLabel}` : '',
      isReturnToCaptain && returnReason ? `Lý do trả lại / Nội dung không đạt: ${returnReason}` : '',
      isReturnToCaptain && inspectorName ? `Nhân viên BQL Cảng kiểm tra: ${inspectorName}` : '',
      `Phương tiện: ${vesselName}${vesselRegNumber ? ` (${vesselRegNumber})` : ''}`,
      `Tuyến hành trình: ${routeName || `${departurePortName} -> ${arrivalPortName}`}`,
      `Bến rời / Bến đến: ${departurePortName} -> ${arrivalPortName}`,
      `Giờ dự kiến xuất bến: ${scheduledDepartureTime}`,
      `Thuyền trưởng: ${captainName || '—'} | Người nộp hồ sơ: ${declarantName || '—'}`,
      `Hành khách / Hàng hóa: ${passengerCount} hành khách · ${cargoTons} tấn hàng`,
      appUrl
        ? isReturnToCaptain
          ? `Vui lòng đăng nhập hệ thống để chỉnh sửa và nộp lại hồ sơ: ${appUrl}`
          : `Truy cập hệ thống để xử lý: ${appUrl}`
        : '',
      '------------------------------------------------------------------',
      isReturnToCaptain
        ? 'Email này được gửi tự động từ Ban Quản lý cảng khi hồ sơ kiểm tra thực tế tại bến chưa đạt điều kiện an toàn.'
        : 'Email này được gửi tự động đến Giám đốc Ban Quản lý cảng, Trưởng phòng An toàn giao thông và nhóm tài khoản xử lý tiếp theo.',
    ].filter(Boolean);

    const safeHref = /^https?:\/\//i.test(appUrl) ? appUrl : '';
    const headerBg = isReturnToCaptain ? '#b45309' : '#072b61';
    const headerTitle =
      payload.stage === 'PORT_RETURNED_TO_CAPTAIN'
        ? `Thông báo trả lại hồ sơ cần khắc phục: ${escapeHtml(tripNumber)}`
        : payload.stage === 'PORT_REJECTED_TO_CAPTAIN'
        ? `Thông báo không chấp thuận hồ sơ: ${escapeHtml(tripNumber)}`
        : `Thông báo hồ sơ mới chờ xử lý: ${escapeHtml(tripNumber)}`;
    const bannerStyle = isReturnToCaptain
      ? 'margin: 0 0 12px; padding: 10px 12px; background: #fffbeb; border-left: 4px solid #d97706; color: #92400e; font-weight: 600;'
      : 'margin: 0 0 12px; padding: 10px 12px; background: #eff6ff; border-left: 4px solid #1d4ed8; color: #1e3a8a; font-weight: 600;';
    const buttonText = isReturnToCaptain
      ? 'Mở hệ thống để chỉnh sửa & nộp lại hồ sơ'
      : 'Mở hệ thống kiểm tra & xử lý hồ sơ';

    const smtpPreview = this.getSmtpSettings();
    const contactEmail = smtpPreview.replyTo || smtpPreview.user;
    const html = `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin: 0; padding: 16px; background-color: #f1f5f9; font-family: Arial, Helvetica, sans-serif; color: #0f172a;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width: 640px; margin: 0 auto; background-color: #ffffff; border: 1px solid #cbd5e1; border-radius: 12px; overflow: hidden;">
    <tr>
      <td style="background-color: ${headerBg}; color: #ffffff; padding: 16px 20px;">
        <div style="font-size: 11px; letter-spacing: 0.5px; text-transform: uppercase; opacity: 0.92;">Sở Xây dựng tỉnh Quảng Ngãi • Hệ thống cấp phép rời cảng VR-SB</div>
        <div style="font-size: 17px; font-weight: 700; margin-top: 4px;">${headerTitle}</div>
      </td>
    </tr>
    <tr>
      <td style="padding: 20px; background-color: #ffffff; font-size: 13px; line-height: 1.6;">
        <p style="${bannerStyle}">
          ${escapeHtml(stageLabel)}
        </p>
        ${
          isReturnToCaptain && returnReason
            ? `<div style="margin: 0 0 14px; padding: 12px; background-color: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; color: #991b1b;">
                <div style="font-weight: 700; margin-bottom: 4px;">Nội dung không đạt &amp; Yêu cầu khắc phục:</div>
                <div>${escapeHtml(returnReason)}</div>
                ${returnScopeLabel ? `<div style="margin-top: 6px; font-size: 12px; color: #7f1d1d;"><strong>Phạm vi:</strong> ${escapeHtml(returnScopeLabel)}</div>` : ''}
              </div>`
            : ''
        }
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse: collapse; font-size: 13px;">
          <tr><td style="padding: 6px 8px; color: #475569; border-bottom: 1px solid #e2e8f0; width: 38%;">Mã hồ sơ</td><td style="padding: 6px 8px; font-weight: 700; border-bottom: 1px solid #e2e8f0;">${escapeHtml(tripNumber)}</td></tr>
          ${noticeNumber ? `<tr><td style="padding: 6px 8px; color: #475569; border-bottom: 1px solid #e2e8f0;">Số TB chấp thuận BQL</td><td style="padding: 6px 8px; font-weight: 700; border-bottom: 1px solid #e2e8f0;">${escapeHtml(noticeNumber)}</td></tr>` : ''}
          ${isReturnToCaptain && inspectorName ? `<tr><td style="padding: 6px 8px; color: #475569; border-bottom: 1px solid #e2e8f0;">Nhân viên BQL Cảng KT</td><td style="padding: 6px 8px; font-weight: 700; border-bottom: 1px solid #e2e8f0;">${escapeHtml(inspectorName)}</td></tr>` : ''}
          <tr><td style="padding: 6px 8px; color: #475569; border-bottom: 1px solid #e2e8f0;">Phương tiện</td><td style="padding: 6px 8px; font-weight: 700; border-bottom: 1px solid #e2e8f0;">${escapeHtml(vesselName)}${vesselRegNumber ? ` (${escapeHtml(vesselRegNumber)})` : ''}</td></tr>
          <tr><td style="padding: 6px 8px; color: #475569; border-bottom: 1px solid #e2e8f0;">Tuyến / Bến cảng</td><td style="padding: 6px 8px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(departurePortName)} &rarr; ${escapeHtml(arrivalPortName)}</td></tr>
          <tr><td style="padding: 6px 8px; color: #475569; border-bottom: 1px solid #e2e8f0;">Dự kiến xuất bến</td><td style="padding: 6px 8px; font-weight: 700; border-bottom: 1px solid #e2e8f0;">${escapeHtml(scheduledDepartureTime)}</td></tr>
          <tr><td style="padding: 6px 8px; color: #475569; border-bottom: 1px solid #e2e8f0;">Thuyền trưởng / Người nộp</td><td style="padding: 6px 8px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(captainName || '—')} / ${escapeHtml(declarantName || '—')}</td></tr>
          <tr><td style="padding: 6px 8px; color: #475569;">Hành khách / Hàng hóa</td><td style="padding: 6px 8px;">${passengerCount} hành khách &middot; ${cargoTons} tấn hàng</td></tr>
        </table>
        ${
          safeHref
            ? `<div style="margin-top: 16px;">
                <a href="${escapeHtml(safeHref)}" style="display: inline-block; padding: 10px 18px; background-color: ${isReturnToCaptain ? '#d97706' : '#0d62e8'}; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: 700;">${buttonText}</a>
                <p style="margin: 8px 0 0; font-size: 11px; color: #475569; word-break: break-all;">Đường dẫn truy cập trực tiếp: <a href="${escapeHtml(safeHref)}" style="color: #0d62e8;">${escapeHtml(safeHref)}</a></p>
              </div>`
            : ''
        }
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 18px 0 12px;" />
        <p style="margin: 0; font-size: 11px; color: #475569; line-height: 1.55;">
          <strong>Phòng An toàn giao thông — Sở Xây dựng tỉnh Quảng Ngãi</strong><br />
          ${
            isReturnToCaptain
              ? 'Thư thông báo kết quả kiểm tra thực tế tại bến từ Ban Quản lý cảng gửi Chủ tàu/Thuyền trưởng.'
              : 'Thư thông báo nghiệp vụ cấp phép rời cảng, bến thủy nội địa VR-SB gửi cán bộ phụ trách xử lý hồ sơ.'
          }<br />
          Hỗ trợ &amp; phản hồi: <a href="mailto:${escapeHtml(contactEmail)}" style="color: #0d62e8; text-decoration: none;">${escapeHtml(contactEmail)}</a>
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const dispatchResult = await this.dispatchViaSmtp({
      recipients,
      subject,
      text: textLines.join('\n'),
      html,
      replyTo: contactEmail,
    });

    const entry: EmailDispatchLogEntry = {
      ...baseLog,
      status: dispatchResult.status,
      messageId: dispatchResult.messageId,
      error: dispatchResult.error,
    };
    this.appendLog(entry);
    return entry;
  }

  public async sendTestEmail(
    targetEmails: string[],
    actorEmail: string
  ): Promise<EmailDispatchLogEntry> {
    const config = this.readConfig();
    const recipients = parseValidEmailList(
      targetEmails.length > 0
        ? targetEmails
        : [
            ...parseValidEmailList(config.portDirectorEmails),
            ...parseValidEmailList(config.deptHeadEmails),
            ...parseValidEmailList(config.nextStageExtraEmails),
            actorEmail,
          ]
    );

    const subject = 'Kiểm tra kết nối gửi Email thông báo hồ sơ VR-SB Quảng Ngãi';
    const baseLog: Omit<EmailDispatchLogEntry, 'status'> = {
      id: `MAIL-TEST-${Date.now()}`,
      timestamp: new Date().toISOString(),
      tripNumber: 'TEST-SMTP',
      stage: 'TEST',
      subject,
      recipients,
      triggeredByEmail: sanitizeSingleLine(actorEmail, 160).toLowerCase(),
    };

    if (recipients.length === 0) {
      const entry: EmailDispatchLogEntry = {
        ...baseLog,
        status: 'NO_RECIPIENTS',
        error: 'Chưa nhập địa chỉ email nhận thông báo để kiểm tra.',
      };
      this.appendLog(entry);
      return entry;
    }

    const smtpPreview = this.getSmtpSettings();
    const contactEmail = smtpPreview.replyTo || smtpPreview.user;
    const sentTimeLabel = new Date().toLocaleString('vi-VN');
    const result = await this.dispatchViaSmtp({
      recipients,
      subject,
      text: [
        'Sở Xây dựng tỉnh Quảng Ngãi — Hệ thống Quản lý Cấp lệnh VR-SB',
        `Đây là email kiểm tra kết nối máy chủ gửi thông báo (thực hiện bởi ${actorEmail} lúc ${sentTimeLabel}).`,
        `Liên hệ phản hồi: ${contactEmail}`,
      ].join('\n'),
      html: `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin: 0; padding: 16px; background-color: #f1f5f9; font-family: Arial, Helvetica, sans-serif; color: #0f172a;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border: 1px solid #cbd5e1; border-radius: 12px; overflow: hidden;">
    <tr>
      <td style="background-color: #072b61; color: #ffffff; padding: 14px 18px;">
        <div style="font-size: 11px; text-transform: uppercase; opacity: 0.9;">Sở Xây dựng tỉnh Quảng Ngãi • Hệ thống VR-SB</div>
        <div style="font-size: 16px; font-weight: 700; margin-top: 4px;">Kiểm tra gửi Email thông báo thành công</div>
      </td>
    </tr>
    <tr>
      <td style="padding: 18px; font-size: 13px; line-height: 1.6; color: #334155;">
        <p style="margin: 0 0 10px;">Hệ thống Cấp phép rời cảng VR-SB Quảng Ngãi đã kết nối thành công với máy chủ gửi mail SMTP và gửi riêng từng người nhận.</p>
        <p style="margin: 0; font-size: 12px; color: #64748b;">Thực hiện bởi: <strong>${escapeHtml(actorEmail)}</strong> &middot; Thời gian: ${escapeHtml(sentTimeLabel)}</p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 14px 0 10px;" />
        <p style="margin: 0; font-size: 11px; color: #64748b;">Phòng An toàn giao thông — Sở Xây dựng tỉnh Quảng Ngãi &middot; Hỗ trợ: ${escapeHtml(contactEmail)}</p>
      </td>
    </tr>
  </table>
</body>
</html>`,
      replyTo: contactEmail,
    });

    const entry: EmailDispatchLogEntry = {
      ...baseLog,
      status: result.status,
      messageId: result.messageId,
      error: result.error,
    };
    this.appendLog(entry);
    return entry;
  }
}
