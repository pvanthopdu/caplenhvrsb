/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { TripRecord, UserAccount } from '../types';
import { repository } from './repository';
import { sessionManager } from './sessionManager';
import { formatDateTime } from '../utils/formatters';

export interface EmailNotificationServerConfig {
  enabled: boolean;
  portDirectorEmails: string;
  deptHeadEmails: string;
  nextStageExtraEmails: string;
  updatedAt?: string | null;
  updatedByEmail?: string;
}

export interface EmailDispatchLogItem {
  id: string;
  timestamp: string;
  tripNumber: string;
  stage:
    | 'NEW_DOSSIER_TO_PORT'
    | 'PORT_APPROVED_TO_DEPT'
    | 'RESUBMITTED_TO_DEPT'
    | 'PORT_RETURNED_TO_CAPTAIN'
    | 'PORT_REJECTED_TO_CAPTAIN'
    | 'TEST';
  subject: string;
  recipients: string[];
  status: 'SENT' | 'PENDING_SMTP_CONFIG' | 'SKIPPED_DISABLED' | 'NO_RECIPIENTS' | 'FAILED';
  messageId?: string;
  error?: string;
  triggeredByEmail?: string;
}

export interface EmailNotificationServerStatus {
  config: EmailNotificationServerConfig;
  smtpConfigured: boolean;
  smtpHost: string;
  smtpFrom: string;
  recentLogs: EmailDispatchLogItem[];
}

const EMAIL_RE = /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/;

export function parseEmailAddresses(raw?: string): string[] {
  if (!raw) return [];
  const unique = new Set<string>();
  raw
    .split(/[,;\s]+/)
    .map((item) => item.trim().toLowerCase())
    .forEach((addr) => {
      if (addr && EMAIL_RE.test(addr)) unique.add(addr);
    });
  return Array.from(unique);
}

/**
 * Thu thập đầy đủ danh sách email nhóm xử lý tiếp theo khi có hồ sơ mới:
 * - Giám đốc Ban Quản lý cảng (cấu hình + tài khoản liên quan)
 * - Trưởng phòng An toàn giao thông (cấu hình + tài khoản vai trò DEPT_HEAD)
 * - Nhóm cán bộ xử lý bước tiếp theo (PORT_STAFF theo bến hoặc OFFICER tại Sở)
 */
export function collectNextStageRecipientEmails(
  trip: TripRecord,
  stage: 'NEW_DOSSIER_TO_PORT' | 'PORT_APPROVED_TO_DEPT' | 'RESUBMITTED_TO_DEPT'
): string[] {
  const adminConfig = repository.getAdminConfig();
  const recipients = new Set<string>();

  parseEmailAddresses(adminConfig.portDirectorEmails).forEach((e) => recipients.add(e));
  parseEmailAddresses(adminConfig.deptHeadEmails).forEach((e) => recipients.add(e));
  parseEmailAddresses(adminConfig.nextStageExtraEmails).forEach((e) => recipients.add(e));

  const users = repository.getAllUsers();
  for (const user of users) {
    if (user.status === 'LOCKED' || user.isActive === false) continue;
    const email = (user.email || '').trim().toLowerCase();
    if (!email || !EMAIL_RE.test(email)) continue;

    // Luôn bao gồm Trưởng phòng An toàn giao thông
    if (user.role === 'DEPT_HEAD') {
      recipients.add(email);
      continue;
    }

    // Bao gồm tài khoản Giám đốc Ban Quản lý cảng nếu được khai báo trong chức danh/đơn vị/ghi chú
    const desc = `${user.fullName || ''} ${user.department || ''} ${user.notes || ''}`.toLowerCase();
    if (desc.includes('giám đốc') && (desc.includes('cảng') || desc.includes('bql'))) {
      recipients.add(email);
      continue;
    }

    // Nhóm xử lý tiếp theo tùy theo bước
    if (stage === 'NEW_DOSSIER_TO_PORT' && user.role === 'PORT_STAFF') {
      if (!user.assignedPortId || user.assignedPortId === trip.departurePortId) {
        recipients.add(email);
      }
    } else if (
      (stage === 'PORT_APPROVED_TO_DEPT' || stage === 'RESUBMITTED_TO_DEPT') &&
      user.role === 'OFFICER'
    ) {
      recipients.add(email);
    }
  }

  return Array.from(recipients);
}

/**
 * Thu thập danh sách email của Chủ tàu / Thuyền trưởng phụ trách hồ sơ để gửi thông báo
 * khi Ban Quản lý cảng kiểm tra thực tế không đạt và trả lại hồ sơ.
 */
export function collectCaptainRecipientEmails(trip: TripRecord): string[] {
  const recipients = new Set<string>();
  const allUsers = repository.getAllUsers();
  const captainUserIds = new Set(repository.getCaptainRecipientIdsForTrip(trip));
  if (trip.createdById) {
    captainUserIds.add(trip.createdById);
  }

  for (const user of allUsers) {
    if (user.status === 'LOCKED' || user.isActive === false) continue;
    const email = (user.email || '').trim().toLowerCase();
    if (!email || !EMAIL_RE.test(email)) continue;

    if (captainUserIds.has(user.id)) {
      recipients.add(email);
      continue;
    }

    if (
      user.role === 'CAPTAIN' &&
      Array.isArray(user.assignedVesselIds) &&
      user.assignedVesselIds.includes(trip.vesselId)
    ) {
      recipients.add(email);
    }
  }

  return Array.from(recipients);
}

export async function dispatchPortReturnEmailNotification(params: {
  trip: TripRecord;
  actor: UserAccount;
  reason: string;
  returnScopeLabel?: string;
  isClosedReject?: boolean;
  additionalEmails?: string;
}): Promise<{
  ok: boolean;
  status?: EmailDispatchLogItem['status'];
  recipients: string[];
  error?: string;
}> {
  const adminConfig = repository.getAdminConfig();
  if (adminConfig.emailNotificationsEnabled === false) {
    return { ok: true, status: 'SKIPPED_DISABLED', recipients: [] };
  }

  const autoCaptainEmails = collectCaptainRecipientEmails(params.trip);
  const manualEmails = parseEmailAddresses(params.additionalEmails);
  const targetRecipients = Array.from(new Set([...autoCaptainEmails, ...manualEmails]));
  const stage = params.isClosedReject ? 'PORT_REJECTED_TO_CAPTAIN' : 'PORT_RETURNED_TO_CAPTAIN';

  try {
    const response = await fetch('/api/notifications/dossier-email', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        ...sessionManager.getSessionHeaders(),
      },
      body: JSON.stringify({
        tripNumber: params.trip.tripNumber,
        vesselName: params.trip.vesselName,
        vesselRegNumber: params.trip.vesselRegNumber,
        routeName: params.trip.routeName,
        departurePortName: params.trip.departurePortName,
        arrivalPortName: params.trip.arrivalPortName,
        scheduledDepartureTime: formatDateTime(params.trip.scheduledDepartureTime),
        passengerCount: params.trip.passengerCount,
        cargoTons: params.trip.cargoTons,
        captainName: params.trip.captainName,
        declarantName: params.trip.actualDeclarantName || params.trip.captainName,
        stage,
        returnReason: params.reason,
        returnScopeLabel: params.returnScopeLabel,
        inspectorName: params.actor.fullName,
        extraRecipients: targetRecipients,
        appUrl: typeof window !== 'undefined' ? window.location.origin : '',
      }),
    });

    if (response.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      return { ok: false, recipients: targetRecipients, error: 'Phiên đăng nhập đã hết hạn.' };
    }

    const data = await response.json().catch(() => ({}));
    const logItem = data?.log as EmailDispatchLogItem | undefined;
    const finalRecipients = logItem?.recipients || targetRecipients;

    repository.addAuditLog({
      userId: params.actor.id,
      userName: params.actor.fullName,
      userRole: params.actor.role,
      action: params.isClosedReject
        ? 'GỬI_EMAIL_KHÔNG_CHẤP_THUẬN_CHỦ_TÀU'
        : 'GỬI_EMAIL_TRẢ_HỒ_SƠ_CHỦ_TÀU',
      targetId: params.trip.id,
      targetType: 'TRIP',
      details:
        logItem?.status === 'SENT'
          ? `Đã gửi email thông báo trả lại hồ sơ ${params.trip.tripNumber} tới Chủ tàu (${finalRecipients.join(', ')}). Lý do: ${params.reason}`
          : `Đã ghi nhận thông báo email trả lại hồ sơ ${params.trip.tripNumber} tới ${finalRecipients.join(', ') || 'Chủ tàu'} (${logItem?.status || 'QUEUED'}). Lý do: ${params.reason}`,
    });

    return {
      ok: Boolean(data?.success),
      status: logItem?.status,
      recipients: finalRecipients,
      error: logItem?.error || data?.message,
    };
  } catch (err: any) {
    return {
      ok: false,
      recipients: targetRecipients,
      error: err?.message || 'Không thể kết nối máy chủ gửi email thông báo trả hồ sơ.',
    };
  }
}

export async function dispatchNewDossierEmailNotification(params: {
  trip: TripRecord;
  actor: UserAccount;
  stage: 'NEW_DOSSIER_TO_PORT' | 'PORT_APPROVED_TO_DEPT' | 'RESUBMITTED_TO_DEPT';
  isResubmission?: boolean;
}): Promise<{
  ok: boolean;
  status?: EmailDispatchLogItem['status'];
  recipients: string[];
  error?: string;
}> {
  const adminConfig = repository.getAdminConfig();
  if (adminConfig.emailNotificationsEnabled === false) {
    return { ok: true, status: 'SKIPPED_DISABLED', recipients: [] };
  }

  const extraRecipients = collectNextStageRecipientEmails(params.trip, params.stage);

  try {
    const response = await fetch('/api/notifications/dossier-email', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        ...sessionManager.getSessionHeaders(),
      },
      body: JSON.stringify({
        tripNumber: params.trip.tripNumber,
        vesselName: params.trip.vesselName,
        vesselRegNumber: params.trip.vesselRegNumber,
        routeName: params.trip.routeName,
        departurePortName: params.trip.departurePortName,
        arrivalPortName: params.trip.arrivalPortName,
        scheduledDepartureTime: formatDateTime(params.trip.scheduledDepartureTime),
        passengerCount: params.trip.passengerCount,
        cargoTons: params.trip.cargoTons,
        captainName: params.trip.captainName,
        declarantName: params.trip.actualDeclarantName || params.actor.fullName,
        stage: params.stage,
        isResubmission: Boolean(params.isResubmission),
        noticeNumber: params.trip.approvalNotice?.noticeNumber,
        extraRecipients,
        appUrl: typeof window !== 'undefined' ? window.location.origin : '',
      }),
    });

    if (response.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      return { ok: false, recipients: extraRecipients, error: 'Phiên đăng nhập đã hết hạn.' };
    }

    const data = await response.json().catch(() => ({}));
    const logItem = data?.log as EmailDispatchLogItem | undefined;
    const finalRecipients = logItem?.recipients || extraRecipients;

    if (finalRecipients.length > 0) {
      repository.addAuditLog({
        userId: params.actor.id,
        userName: params.actor.fullName,
        userRole: params.actor.role,
        action: 'GỬI_EMAIL_THÔNG_BÁO_HỒ_SƠ',
        targetId: params.trip.id,
        targetType: 'TRIP',
        details:
          logItem?.status === 'SENT'
            ? `Đã gửi email thông báo hồ sơ ${params.trip.tripNumber} đến ${finalRecipients.join(', ')}.`
            : `Đã ghi nhận thông báo email hồ sơ ${params.trip.tripNumber} tới ${finalRecipients.join(', ')} (${logItem?.status || 'QUEUED'}).`,
      });
    }

    return {
      ok: Boolean(data?.success),
      status: logItem?.status,
      recipients: finalRecipients,
      error: logItem?.error || data?.message,
    };
  } catch (err: any) {
    return {
      ok: false,
      recipients: extraRecipients,
      error: err?.message || 'Không thể kết nối máy chủ gửi email thông báo.',
    };
  }
}

export async function fetchServerEmailNotificationStatus(): Promise<EmailNotificationServerStatus | null> {
  try {
    const res = await fetch('/api/system/email-notification-config', {
      method: 'GET',
      credentials: 'include',
      headers: {
        ...sessionManager.getSessionHeaders(),
      },
    });
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      return null;
    }
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.success) return null;
    return {
      config: data.config,
      smtpConfigured: Boolean(data.smtpConfigured),
      smtpHost: data.smtpHost || '',
      smtpFrom: data.smtpFrom || '',
      recentLogs: Array.isArray(data.recentLogs) ? data.recentLogs : [],
    };
  } catch {
    return null;
  }
}

export async function saveServerEmailNotificationConfig(
  config: Pick<
    EmailNotificationServerConfig,
    'enabled' | 'portDirectorEmails' | 'deptHeadEmails' | 'nextStageExtraEmails'
  >
): Promise<{ success: boolean; error?: string; config?: EmailNotificationServerConfig }> {
  try {
    const res = await fetch('/api/system/email-notification-config', {
      method: 'PUT',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        ...sessionManager.getSessionHeaders(),
      },
      body: JSON.stringify(config),
    });
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      return { success: false, error: 'Phiên đăng nhập đã hết hạn.' };
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      return { success: false, error: data?.message || data?.error || 'Không thể lưu cấu hình email.' };
    }
    return { success: true, config: data.config };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Lỗi kết nối máy chủ.' };
  }
}

export async function sendTestNotificationEmail(
  targetEmails?: string[]
): Promise<{ success: boolean; log?: EmailDispatchLogItem; error?: string }> {
  try {
    const res = await fetch('/api/system/email-notification-test', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        ...sessionManager.getSessionHeaders(),
      },
      body: JSON.stringify({ targetEmails: targetEmails || [] }),
    });
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      return { success: false, error: 'Phiên đăng nhập đã hết hạn.' };
    }
    const data = await res.json().catch(() => ({}));
    return {
      success: Boolean(data?.success),
      log: data?.log,
      error: data?.message || data?.log?.error,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Không thể gửi email kiểm tra.' };
  }
}
