/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { auth } from '../firebase';
import { sessionManager } from './sessionManager';

export type BackupScope = 'FULL' | 'DATABASE_ONLY' | 'DOSSIERS_ONLY' | 'SELECTED_DOSSIERS';
export type BackupTrigger = 'MANUAL' | 'AUTO_SCHEDULE' | 'PRE_RESTORE';

export interface SystemBackupRecord {
  backupId: string;
  fileName: string;
  scope: BackupScope;
  trigger: BackupTrigger;
  createdAt: string;
  createdByEmail: string;
  createdByName: string;
  note?: string;
  sizeBytes: number;
  sha256: string;
  hasDatabaseSnapshot: boolean;
  tripsCount: number;
  incomingDossiersCount: number;
  vesselsCount: number;
  crewCount: number;
  usersCount: number;
  dossierFoldersCount: number;
  dossierFilesCount: number;
  selectedTripNumbers?: string[];
}

export interface BackupScheduleConfig {
  enabled: boolean;
  frequency: 'DAILY' | 'WEEKLY';
  runHour: number;
  retentionCount: number;
  lastRunAt?: string | null;
  lastBackupId?: string | null;
  lastError?: string | null;
  updatedAt?: string;
  updatedByEmail?: string;
}

export interface SystemBackupsOverview {
  backupsDir: string;
  storageRoot: string;
  totalBackups: number;
  totalSizeBytes: number;
  backups: SystemBackupRecord[];
  schedule: BackupScheduleConfig;
  dossiersSummary: {
    totalFolders: number;
    totalFiles: number;
    totalSizeBytes: number;
  };
}

export interface RestoreBackupResponse {
  restoredFoldersCount: number;
  restoredFilesCount: number;
  skippedFilesCount: number;
  restoredConfigsCount: number;
  hasDatabaseSnapshot: boolean;
  databaseJson: string | null;
  preRestoreBackupId: string | null;
  manifest: Record<string, any> | null;
}

async function buildAdminHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'XMLHttpRequest',
    ...sessionManager.getSessionHeaders(),
    ...(extra || {}),
  };
  try {
    if (auth.currentUser) {
      const idToken = await auth.currentUser.getIdToken();
      if (idToken) {
        headers['X-Firebase-Id-Token'] = idToken;
      }
    }
  } catch {
    // Fallback to cookie/session header only
  }
  return headers;
}

function triggerBrowserDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export const systemBackupService = {
  async listBackups(): Promise<SystemBackupsOverview> {
    const headers = await buildAdminHeaders();
    const res = await fetch('/api/admin/backups', {
      method: 'GET',
      credentials: 'include',
      headers,
    });
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw new Error(data.message || 'Không thể tải danh sách bản sao lưu trên máy chủ.');
    }
    return data as SystemBackupsOverview;
  },

  async createBackup(params: {
    scope: BackupScope;
    note?: string;
    actorName?: string;
    databaseSnapshot?: unknown;
    selectedTripNumbers?: string[];
  }): Promise<SystemBackupRecord> {
    const headers = await buildAdminHeaders({ 'Content-Type': 'application/json' });
    const res = await fetch('/api/admin/backups', {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(params),
    });
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.backup) {
      throw new Error(data.message || 'Không thể tạo bản sao lưu trên máy chủ.');
    }
    return data.backup as SystemBackupRecord;
  },

  async downloadBackupZip(backupId: string, fallbackFileName?: string): Promise<void> {
    const headers = await buildAdminHeaders();
    const res = await fetch(`/api/admin/backups/${encodeURIComponent(backupId)}/download`, {
      method: 'GET',
      credentials: 'include',
      headers,
    });
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    }
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.message || 'Không thể tải tệp sao lưu từ máy chủ.');
    }
    const blob = await res.blob();
    const disp = res.headers.get('content-disposition') || '';
    const match = disp.match(/filename="([^"]+)"/i);
    const fileName = match?.[1] || fallbackFileName || `${backupId}.zip`;
    triggerBrowserDownload(blob, fileName);
  },

  async downloadSingleDossierZip(tripNumber: string): Promise<void> {
    const headers = await buildAdminHeaders();
    const res = await fetch(
      `/api/admin/dossiers/${encodeURIComponent(tripNumber)}/export-zip`,
      {
        method: 'GET',
        credentials: 'include',
        headers,
      }
    );
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    }
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.message || `Không thể xuất gói hồ sơ ${tripNumber}.`);
    }
    const blob = await res.blob();
    const disp = res.headers.get('content-disposition') || '';
    const match = disp.match(/filename="([^"]+)"/i);
    const fileName = match?.[1] || `HoSo_${tripNumber}.zip`;
    triggerBrowserDownload(blob, fileName);
  },

  async restoreFromStoredBackup(
    backupId: string,
    options: {
      actorName?: string;
      overwriteExisting?: boolean;
      restoreDossierFiles?: boolean;
      restoreServerConfig?: boolean;
    }
  ): Promise<RestoreBackupResponse> {
    const headers = await buildAdminHeaders({ 'Content-Type': 'application/json' });
    const res = await fetch(`/api/admin/backups/${encodeURIComponent(backupId)}/restore`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(options),
    });
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.result) {
      throw new Error(data.message || 'Không thể khôi phục từ bản sao lưu này.');
    }
    return data.result as RestoreBackupResponse;
  },

  async restoreFromUploadedZip(
    file: File,
    options: {
      actorName?: string;
      overwriteExisting?: boolean;
      restoreDossierFiles?: boolean;
      restoreServerConfig?: boolean;
    }
  ): Promise<RestoreBackupResponse> {
    const query = new URLSearchParams({
      overwriteExisting: String(Boolean(options.overwriteExisting)),
      restoreDossierFiles: String(options.restoreDossierFiles !== false),
      restoreServerConfig: String(options.restoreServerConfig !== false),
    });
    const headers = await buildAdminHeaders({
      'Content-Type': 'application/zip',
      ...(options.actorName ? { 'X-Actor-Name': encodeURIComponent(options.actorName) } : {}),
    });
    const arrayBuffer = await file.arrayBuffer();
    const res = await fetch(`/api/admin/backups/restore-upload?${query.toString()}`, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: arrayBuffer,
    });
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.result) {
      throw new Error(data.message || 'Không thể khôi phục tệp gói sao lưu .zip đã tải lên.');
    }
    return data.result as RestoreBackupResponse;
  },

  async deleteBackup(backupId: string): Promise<void> {
    const headers = await buildAdminHeaders();
    const res = await fetch(`/api/admin/backups/${encodeURIComponent(backupId)}`, {
      method: 'DELETE',
      credentials: 'include',
      headers,
    });
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw new Error(data.message || 'Không thể xóa bản sao lưu trên máy chủ.');
    }
  },

  async saveSchedule(config: {
    enabled: boolean;
    frequency: 'DAILY' | 'WEEKLY';
    runHour: number;
    retentionCount: number;
  }): Promise<BackupScheduleConfig> {
    const headers = await buildAdminHeaders({ 'Content-Type': 'application/json' });
    const res = await fetch('/api/admin/backups/schedule', {
      method: 'PUT',
      credentials: 'include',
      headers,
      body: JSON.stringify(config),
    });
    if (res.status === 401) {
      sessionManager.handleUnauthorizedResponse();
      throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.schedule) {
      throw new Error(data.message || 'Không thể lưu lịch sao lưu tự động.');
    }
    return data.schedule as BackupScheduleConfig;
  },
};
