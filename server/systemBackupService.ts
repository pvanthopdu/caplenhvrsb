/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import {
  MAX_SERVER_UPLOAD_BYTES,
  resolveConfinedPath,
  resolveDossierStorageRoot,
  sanitizeDossierCode,
  sanitizeStoredFileName,
  sanitizeSubFolder,
} from './dossierStorageService.ts';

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
  runHour: number; // 0..23 (giờ địa phương server)
  retentionCount: number; // Giữ tối đa N bản sao lưu tự động gần nhất (1..30)
  lastRunAt?: string | null;
  lastBackupId?: string | null;
  lastError?: string | null;
  updatedAt?: string;
  updatedByEmail?: string;
}

export interface RestoreBackupResult {
  restoredFoldersCount: number;
  restoredFilesCount: number;
  skippedFilesCount: number;
  restoredConfigsCount: number;
  hasDatabaseSnapshot: boolean;
  databaseJson: string | null;
  preRestoreBackupId: string | null;
  manifest: Record<string, any> | null;
}

const BACKUP_SCHEMA_VERSION = 'VRSB_FULL_BACKUP_ZIP_V1';
const SAFE_BACKUP_ID_REGEX = /^[A-Za-z0-9._-]{8,120}$/;
const ALLOWED_DOSSIER_ROOT_JSON = new Set([
  'ho-so-chuyen.json',
  'ho-so-den.json',
  'manifest.json',
]);
const ALLOWED_PERMIT_JSON = new Set(['thong-tin-lenh.json']);
const ALLOWED_SERVER_CONFIG_FILES = new Set([
  'admin-contact.json',
  'duty-shifts.json',
  'email-notification-config.json',
  'email-recipient-directory.json',
]);
const ALLOWED_RESTORE_BINARY_EXTS = new Set([
  '.pdf',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.doc',
  '.docx',
]);

// Giới hạn an toàn chống zip-bomb khi khôi phục
const MAX_RESTORE_FILES = 10_000;
const MAX_RESTORE_TOTAL_BYTES = 500 * 1024 * 1024; // 500 MB

const DEFAULT_SCHEDULE_CONFIG: BackupScheduleConfig = {
  enabled: false,
  frequency: 'DAILY',
  runHour: 2,
  retentionCount: 7,
  lastRunAt: null,
  lastBackupId: null,
  lastError: null,
};

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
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

function formatBackupStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(
    date.getHours()
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * Loại bỏ các trường nhạy cảm (như password) khỏi bản snapshot dữ liệu trước khi đóng gói.
 */
function sanitizeDatabaseSnapshotForBackup(rawInput: unknown): {
  sanitized: Record<string, any> | null;
  stats: {
    tripsCount: number;
    incomingDossiersCount: number;
    vesselsCount: number;
    crewCount: number;
    usersCount: number;
  };
} {
  if (!rawInput) {
    return {
      sanitized: null,
      stats: {
        tripsCount: 0,
        incomingDossiersCount: 0,
        vesselsCount: 0,
        crewCount: 0,
        usersCount: 0,
      },
    };
  }

  let parsed: Record<string, any> | null = null;
  if (typeof rawInput === 'string') {
    try {
      const obj = JSON.parse(rawInput);
      if (obj && typeof obj === 'object') parsed = obj as Record<string, any>;
    } catch {
      parsed = null;
    }
  } else if (typeof rawInput === 'object') {
    parsed = JSON.parse(JSON.stringify(rawInput)) as Record<string, any>;
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      sanitized: null,
      stats: {
        tripsCount: 0,
        incomingDossiersCount: 0,
        vesselsCount: 0,
        crewCount: 0,
        usersCount: 0,
      },
    };
  }

  const dataObj = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;

  if (Array.isArray(dataObj.users)) {
    dataObj.users = dataObj.users.map((u: any) => {
      if (!u || typeof u !== 'object') return u;
      const { password: _pw, ...safeUser } = u;
      return safeUser;
    });
  }

  const tripsCount = Array.isArray(dataObj.trips) ? dataObj.trips.length : 0;
  const incomingDossiersCount = Array.isArray(dataObj.incomingDossiers)
    ? dataObj.incomingDossiers.length
    : 0;
  const vesselsCount = Array.isArray(dataObj.vessels) ? dataObj.vessels.length : 0;
  const crewCount = Array.isArray(dataObj.crew) ? dataObj.crew.length : 0;
  const usersCount = Array.isArray(dataObj.users) ? dataObj.users.length : 0;

  return {
    sanitized: parsed,
    stats: {
      tripsCount,
      incomingDossiersCount,
      vesselsCount,
      crewCount,
      usersCount,
    },
  };
}

export class SystemBackupService {
  private readonly storageRoot: string;
  private readonly backupsDir: string;
  private readonly systemConfigDir: string;
  private readonly indexFilePath: string;
  private readonly scheduleFilePath: string;
  private readonly cachedDbSnapshotPath: string;

  constructor(customStorageRoot?: string) {
    this.storageRoot = resolveDossierStorageRoot(customStorageRoot);
    this.backupsDir = resolveConfinedPath(this.storageRoot, '_backups');
    this.systemConfigDir = resolveConfinedPath(this.storageRoot, '_system_config');
    this.indexFilePath = resolveConfinedPath(this.backupsDir, 'backup-index.json');
    this.scheduleFilePath = resolveConfinedPath(this.systemConfigDir, 'backup-schedule.json');
    this.cachedDbSnapshotPath = resolveConfinedPath(this.backupsDir, '_latest-db-snapshot.json');
  }

  public getBackupsDir(): string {
    return this.backupsDir;
  }

  public getStorageRoot(): string {
    return this.storageRoot;
  }

  private async ensureDirs(): Promise<void> {
    await fs.mkdir(this.storageRoot, { recursive: true });
    await fs.mkdir(this.backupsDir, { recursive: true });
    await fs.mkdir(this.systemConfigDir, { recursive: true });
  }

  private assertSafeBackupId(rawBackupId: string): string {
    const trimmed = String(rawBackupId || '').trim();
    if (
      !trimmed ||
      trimmed.includes('/') ||
      trimmed.includes('\\') ||
      trimmed.includes('..') ||
      trimmed.includes('\0') ||
      !SAFE_BACKUP_ID_REGEX.test(trimmed)
    ) {
      throw new Error('Mã bản sao lưu không hợp lệ.');
    }
    return trimmed;
  }

  private async readIndex(): Promise<SystemBackupRecord[]> {
    const raw = await readJsonSafe<{ backups?: SystemBackupRecord[] }>(this.indexFilePath);
    const list = Array.isArray(raw?.backups) ? raw!.backups : [];
    const verified: SystemBackupRecord[] = [];
    for (const item of list) {
      if (!item || typeof item.backupId !== 'string' || typeof item.fileName !== 'string') continue;
      try {
        const filePath = resolveConfinedPath(this.backupsDir, item.fileName);
        if (await pathExists(filePath)) {
          verified.push(item);
        }
      } catch {
        // Bỏ qua bản ghi có tên tệp không hợp lệ
      }
    }
    verified.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return verified;
  }

  private async writeIndex(records: SystemBackupRecord[]): Promise<void> {
    await writeJsonAtomic(this.indexFilePath, {
      updatedAt: new Date().toISOString(),
      backups: records,
    });
  }

  public async listBackups(): Promise<{
    backupsDir: string;
    storageRoot: string;
    totalBackups: number;
    totalSizeBytes: number;
    backups: SystemBackupRecord[];
    schedule: BackupScheduleConfig;
  }> {
    await this.ensureDirs();
    const [backups, schedule] = await Promise.all([this.readIndex(), this.getScheduleConfig()]);
    const totalSizeBytes = backups.reduce((acc, item) => acc + (item.sizeBytes || 0), 0);
    return {
      backupsDir: this.backupsDir,
      storageRoot: this.storageRoot,
      totalBackups: backups.length,
      totalSizeBytes,
      backups,
      schedule,
    };
  }

  /**
   * Thêm một thư mục hồ sơ thực tế vào file ZIP (bỏ qua symlink, kiểm soát realpath).
   */
  private async appendDossierFolderToZip(
    zip: JSZip,
    folderName: string,
    zipPrefix: string
  ): Promise<{ filesAdded: number; bytesAdded: number }> {
    const safeFolder = sanitizeDossierCode(folderName);
    const dossierDir = resolveConfinedPath(this.storageRoot, safeFolder);
    if (!(await pathExists(dossierDir))) {
      return { filesAdded: 0, bytesAdded: 0 };
    }

    const resolvedRoot = await fs.realpath(this.storageRoot).catch(() => path.resolve(this.storageRoot));
    const realDossierDir = await fs.realpath(dossierDir);
    if (!realDossierDir.startsWith(resolvedRoot + path.sep)) {
      return { filesAdded: 0, bytesAdded: 0 };
    }

    let filesAdded = 0;
    let bytesAdded = 0;

    // 1. Các tệp JSON gốc trong thư mục hồ sơ
    for (const jsonName of ALLOWED_DOSSIER_ROOT_JSON) {
      const target = resolveConfinedPath(dossierDir, jsonName);
      const st = await fs.lstat(target).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;
      const content = await fs.readFile(target);
      zip.file(`${zipPrefix}${safeFolder}/${jsonName}`, content);
      filesAdded += 1;
      bytesAdded += content.length;
    }

    // 2. Hai thư mục con giay-to/ và lenh-cap-phep/
    for (const sub of ['giay-to', 'lenh-cap-phep'] as const) {
      const subDir = resolveConfinedPath(dossierDir, sub);
      const entries = await fs.readdir(subDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
        const fullPath = resolveConfinedPath(subDir, entry.name);
        const st = await fs.lstat(fullPath).catch(() => null);
        if (!st || !st.isFile() || st.isSymbolicLink()) continue;
        if (st.size > MAX_SERVER_UPLOAD_BYTES) continue;
        const content = await fs.readFile(fullPath);
        zip.file(`${zipPrefix}${safeFolder}/${sub}/${entry.name}`, content);
        filesAdded += 1;
        bytesAdded += content.length;
      }
    }

    return { filesAdded, bytesAdded };
  }

  /**
   * Tạo bản sao lưu trọn gói (.zip) lưu trên Server trong `<storageRoot>/_backups/`.
   */
  public async createBackupArchive(params: {
    scope: BackupScope;
    trigger?: BackupTrigger;
    createdByEmail: string;
    createdByName: string;
    note?: string;
    databaseSnapshot?: unknown;
    selectedTripNumbers?: string[];
  }): Promise<SystemBackupRecord> {
    await this.ensureDirs();
    const now = new Date();
    const nowIso = now.toISOString();
    const trigger: BackupTrigger = params.trigger || 'MANUAL';
    const scope: BackupScope = params.scope || 'FULL';
    const note = typeof params.note === 'string' ? params.note.trim().slice(0, 300) : '';

    const zip = new JSZip();

    // 1. Đóng gói dữ liệu cơ sở dữ liệu (nếu có hoặc lấy từ bản cache gần nhất khi auto-backup)
    let dbInput = params.databaseSnapshot;
    if (!dbInput && scope === 'FULL' && trigger === 'AUTO_SCHEDULE') {
      dbInput = await readJsonSafe<Record<string, any>>(this.cachedDbSnapshotPath);
    }

    const { sanitized: sanitizedDb, stats: dbStats } = sanitizeDatabaseSnapshotForBackup(dbInput);
    const includeDatabase = scope === 'FULL' || scope === 'DATABASE_ONLY';
    let hasDatabaseSnapshot = false;

    if (includeDatabase && sanitizedDb) {
      const dbJsonText = JSON.stringify(sanitizedDb, null, 2);
      zip.file('database/system-database.json', dbJsonText);
      hasDatabaseSnapshot = true;

      // Lưu bản đệm dữ liệu mới nhất để lịch sao lưu tự động ban đêm luôn có cả dữ liệu + hồ sơ
      if (trigger === 'MANUAL') {
        await writeJsonAtomic(this.cachedDbSnapshotPath, sanitizedDb).catch(() => {});
      }
    }

    // 2. Đóng gói tệp cấu hình máy chủ không chứa bí mật (_system_config)
    if (scope === 'FULL' || scope === 'DATABASE_ONLY') {
      for (const cfgFile of ALLOWED_SERVER_CONFIG_FILES) {
        const cfgPath = resolveConfinedPath(this.systemConfigDir, cfgFile);
        const st = await fs.lstat(cfgPath).catch(() => null);
        if (!st || !st.isFile() || st.isSymbolicLink()) continue;
        const raw = await fs.readFile(cfgPath, 'utf8').catch(() => null);
        if (raw) {
          zip.file(`server-config/${cfgFile}`, raw);
        }
      }
    }

    // 3. Đóng gói thư mục hồ sơ thực tế trên Server (ho-so-chuyen/<mã-hồ-sơ>/)
    let dossierFoldersCount = 0;
    let dossierFilesCount = 0;
    let normalizedSelected: string[] | undefined;

    if (scope === 'FULL' || scope === 'DOSSIERS_ONLY' || scope === 'SELECTED_DOSSIERS') {
      let targetFolders: string[] = [];

      if (scope === 'SELECTED_DOSSIERS' && Array.isArray(params.selectedTripNumbers)) {
        const uniqueSet = new Set<string>();
        for (const code of params.selectedTripNumbers) {
          try {
            uniqueSet.add(sanitizeDossierCode(String(code || '')));
          } catch {
            // Bỏ qua mã không hợp lệ
          }
        }
        targetFolders = Array.from(uniqueSet);
        normalizedSelected = targetFolders;
      } else {
        const dirEntries = await fs
          .readdir(this.storageRoot, { withFileTypes: true })
          .catch(() => []);
        targetFolders = dirEntries
          .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'))
          .map((e) => e.name)
          .sort();
      }

      for (const folder of targetFolders) {
        const added = await this.appendDossierFolderToZip(zip, folder, 'ho-so-chuyen/');
        if (added.filesAdded > 0) {
          dossierFoldersCount += 1;
          dossierFilesCount += added.filesAdded;
        }
      }
    }

    const scopeSlug =
      scope === 'FULL'
        ? 'FULL'
        : scope === 'DATABASE_ONLY'
        ? 'DB'
        : scope === 'SELECTED_DOSSIERS'
        ? 'SELECTED'
        : 'DOSSIERS';
    const triggerPrefix =
      trigger === 'AUTO_SCHEDULE' ? 'AUTO' : trigger === 'PRE_RESTORE' ? 'PRERESTORE' : 'BKP';
    const randSuffix = crypto.randomBytes(2).toString('hex');
    const backupId = `${triggerPrefix}_${scopeSlug}_${formatBackupStamp(now)}_${randSuffix}`;
    const fileName = `${backupId}.zip`;

    const manifest = {
      schema: BACKUP_SCHEMA_VERSION,
      backupId,
      fileName,
      scope,
      trigger,
      createdAt: nowIso,
      createdByEmail: params.createdByEmail,
      createdByName: params.createdByName,
      note,
      hasDatabaseSnapshot,
      stats: {
        ...dbStats,
        dossierFoldersCount,
        dossierFilesCount,
      },
      selectedTripNumbers: normalizedSelected,
    };

    zip.file('backup-manifest.json', JSON.stringify(manifest, null, 2));
    zip.file(
      'README-HUONG-DAN-KHOI-PHUC.txt',
      [
        'GOI SAO LUU DU LIEU & HO SO HE THONG CAP PHEP VR-SB QUANG NGAI',
        '================================================================',
        `Ma ban sao luu  : ${backupId}`,
        `Thoi diem tao   : ${nowIso}`,
        `Nguoi thuc hien : ${params.createdByName} (${params.createdByEmail})`,
        `Pham vi         : ${scope}`,
        `Ghi chu         : ${note || '(Khong co)'}`,
        '',
        'Cau truc ben trong tep .zip:',
        '  - backup-manifest.json           : Thong tin kiem ke ban sao luu',
        '  - database/system-database.json  : Du lieu ho so chuyen, tau, thuyen vien, danh muc, nhat ky',
        '  - server-config/                 : Cau hinh lien he quan tri, lich ca truc, cau hinh email thong bao',
        '  - ho-so-chuyen/<Ma_Ho_So>/       : Toan bo giay to dinh kem (giay-to/) va Giay phep (lenh-cap-phep/)',
        '',
        'Luu y bao mat: Goi sao luu KHONG chua khoa API, mat khau SMTP hay khoa phien dang nhap.',
        'De khoi phuc: Dang nhap tai khoan Quan tri he thong -> Quan tri he thong -> tab Sao luu du lieu & Ho so.',
      ].join('\n')
    );

    const zipBuffer = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });

    const sha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');
    const targetPath = resolveConfinedPath(this.backupsDir, fileName);
    const tmpPath = `${targetPath}.tmp-${Date.now()}`;
    await fs.writeFile(tmpPath, zipBuffer);
    await fs.rename(tmpPath, targetPath);

    const record: SystemBackupRecord = {
      backupId,
      fileName,
      scope,
      trigger,
      createdAt: nowIso,
      createdByEmail: params.createdByEmail,
      createdByName: params.createdByName,
      note: note || undefined,
      sizeBytes: zipBuffer.length,
      sha256,
      hasDatabaseSnapshot,
      tripsCount: dbStats.tripsCount,
      incomingDossiersCount: dbStats.incomingDossiersCount,
      vesselsCount: dbStats.vesselsCount,
      crewCount: dbStats.crewCount,
      usersCount: dbStats.usersCount,
      dossierFoldersCount,
      dossierFilesCount,
      selectedTripNumbers: normalizedSelected,
    };

    const existing = await this.readIndex();
    const updated = [record, ...existing.filter((item) => item.backupId !== backupId)];
    await this.writeIndex(updated);

    return record;
  }

  /**
   * Xuất nhanh tệp ZIP riêng lẻ cho 01 mã hồ sơ (giấy tờ + lệnh cấp phép + JSON).
   */
  public async exportSingleDossierZip(rawTripNumber: string): Promise<{
    fileName: string;
    buffer: Buffer;
    filesCount: number;
  } | null> {
    const safeFolder = sanitizeDossierCode(rawTripNumber);
    const dossierDir = resolveConfinedPath(this.storageRoot, safeFolder);
    if (!(await pathExists(dossierDir))) {
      return null;
    }

    const zip = new JSZip();
    const added = await this.appendDossierFolderToZip(zip, safeFolder, '');
    if (added.filesAdded === 0) {
      return null;
    }

    const buffer = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });

    return {
      fileName: `HoSo_${safeFolder}_${formatBackupStamp()}.zip`,
      buffer,
      filesCount: added.filesAdded,
    };
  }

  public async getBackupArchiveForDownload(
    rawBackupId: string
  ): Promise<{ record: SystemBackupRecord; filePath: string; buffer: Buffer } | null> {
    const backupId = this.assertSafeBackupId(rawBackupId);
    const records = await this.readIndex();
    const record = records.find((r) => r.backupId === backupId);
    if (!record) return null;

    const filePath = resolveConfinedPath(this.backupsDir, record.fileName);
    if (!(await pathExists(filePath))) return null;

    const buffer = await fs.readFile(filePath);
    return { record, filePath, buffer };
  }

  public async readBackupDatabaseJson(rawBackupId: string): Promise<{
    record: SystemBackupRecord;
    databaseJson: string | null;
  } | null> {
    const found = await this.getBackupArchiveForDownload(rawBackupId);
    if (!found) return null;

    const zip = await JSZip.loadAsync(found.buffer);
    const dbEntry = zip.file('database/system-database.json');
    const databaseJson = dbEntry ? await dbEntry.async('string') : null;
    return {
      record: found.record,
      databaseJson,
    };
  }

  public async deleteBackup(rawBackupId: string): Promise<boolean> {
    const backupId = this.assertSafeBackupId(rawBackupId);
    const records = await this.readIndex();
    const target = records.find((r) => r.backupId === backupId);
    if (!target) return false;

    const filePath = resolveConfinedPath(this.backupsDir, target.fileName);
    await fs.unlink(filePath).catch(() => {});

    const next = records.filter((r) => r.backupId !== backupId);
    await this.writeIndex(next);
    return true;
  }

  /**
   * Khôi phục thư mục hồ sơ & cấu hình máy chủ từ Buffer tệp `.zip` sao lưu (có bảo vệ Zip-Slip & giới hạn dung lượng).
   */
  public async restoreFromZipBuffer(
    zipBuffer: Buffer,
    options: {
      actorEmail: string;
      actorName: string;
      overwriteExisting?: boolean;
      restoreDossierFiles?: boolean;
      restoreServerConfig?: boolean;
      createPreRestoreSnapshot?: boolean;
    }
  ): Promise<RestoreBackupResult> {
    await this.ensureDirs();

    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(zipBuffer);
    } catch {
      throw new Error('Tệp tải lên không phải là gói sao lưu .zip hợp lệ.');
    }

    const manifestEntry = zip.file('backup-manifest.json');
    let manifest: Record<string, any> | null = null;
    if (manifestEntry) {
      try {
        manifest = JSON.parse(await manifestEntry.async('string')) as Record<string, any>;
      } catch {
        throw new Error('Tệp backup-manifest.json bên trong gói sao lưu bị hỏng.');
      }
      if (manifest?.schema && manifest.schema !== BACKUP_SCHEMA_VERSION) {
        throw new Error(`Phiên bản gói sao lưu không được hỗ trợ (${String(manifest.schema)}).`);
      }
    }

    const dbEntry = zip.file('database/system-database.json');
    const databaseJson = dbEntry ? await dbEntry.async('string') : null;
    if (databaseJson) {
      try {
        JSON.parse(databaseJson);
      } catch {
        throw new Error('Dữ liệu database/system-database.json trong gói sao lưu bị hỏng.');
      }
    }

    const entryNames = Object.keys(zip.files);
    if (entryNames.length > MAX_RESTORE_FILES) {
      throw new Error(`Gói sao lưu chứa quá nhiều tệp (tối đa ${MAX_RESTORE_FILES} tệp).`);
    }

    let hasRecognizedContent = Boolean(manifestEntry || databaseJson);
    for (const rawName of entryNames) {
      const normalized = rawName.replace(/\\/g, '/');
      if (
        normalized.startsWith('/') ||
        normalized.includes('..') ||
        normalized.includes('\0') ||
        /^[A-Za-z]:/.test(normalized)
      ) {
        throw new Error(`Phát hiện đường dẫn không an toàn trong gói sao lưu: ${rawName}`);
      }
      if (normalized.startsWith('ho-so-chuyen/') || normalized.startsWith('server-config/')) {
        hasRecognizedContent = true;
      }
    }
    if (!hasRecognizedContent) {
      throw new Error('Gói tệp .zip không chứa dữ liệu hoặc thư mục hồ sơ VR-SB hợp lệ.');
    }

    // Tự động chụp 1 bản sao lưu an toàn trước khi ghi đè tệp hiện có trên Server
    let preRestoreBackupId: string | null = null;
    const shouldRestoreFiles = options.restoreDossierFiles !== false;
    const shouldRestoreConfig = options.restoreServerConfig !== false;

    if (options.createPreRestoreSnapshot !== false && (shouldRestoreFiles || shouldRestoreConfig)) {
      const safety = await this.createBackupArchive({
        scope: 'DOSSIERS_ONLY',
        trigger: 'PRE_RESTORE',
        createdByEmail: options.actorEmail,
        createdByName: options.actorName,
        note: 'Bản chụp an toàn tự động trước khi khôi phục hồ sơ từ tệp sao lưu',
      });
      preRestoreBackupId = safety.backupId;
    }

    const overwriteExisting = Boolean(options.overwriteExisting);
    const restoredFolders = new Set<string>();
    let restoredFilesCount = 0;
    let skippedFilesCount = 0;
    let restoredConfigsCount = 0;
    let totalExtractedFiles = 0;
    let totalExtractedBytes = 0;

    for (const rawName of entryNames) {
      const zipObj = zip.files[rawName];
      if (!zipObj || zipObj.dir) continue;

      const normalized = rawName.replace(/\\/g, '/');

      // A. Khôi phục cấu hình server không chứa bí mật
      if (shouldRestoreConfig && normalized.startsWith('server-config/')) {
        const cfgFileName = normalized.slice('server-config/'.length);
        if (cfgFileName.includes('/') || !ALLOWED_SERVER_CONFIG_FILES.has(cfgFileName)) {
          continue;
        }
        const rawBuf = await zipObj.async('nodebuffer');
        if (rawBuf.length > 5 * 1024 * 1024) continue;
        // Xác minh JSON hợp lệ trước khi ghi
        JSON.parse(rawBuf.toString('utf8'));
        const targetCfgPath = resolveConfinedPath(this.systemConfigDir, cfgFileName);
        if (!overwriteExisting && (await pathExists(targetCfgPath))) {
          skippedFilesCount += 1;
          continue;
        }
        await fs.writeFile(targetCfgPath, rawBuf);
        restoredConfigsCount += 1;
        totalExtractedFiles += 1;
        totalExtractedBytes += rawBuf.length;
        continue;
      }

      // B. Khôi phục tệp trong ho-so-chuyen/<Ma_Ho_So>/...
      if (shouldRestoreFiles && normalized.startsWith('ho-so-chuyen/')) {
        const rel = normalized.slice('ho-so-chuyen/'.length);
        const segments = rel.split('/').filter(Boolean);
        if (segments.length < 2 || segments.length > 3) continue;

        const folderName = sanitizeDossierCode(segments[0]);
        let targetPath: string;

        if (segments.length === 2) {
          const fileName = segments[1];
          if (!ALLOWED_DOSSIER_ROOT_JSON.has(fileName)) continue;
          targetPath = resolveConfinedPath(this.storageRoot, folderName, fileName);
        } else {
          const subFolder = sanitizeSubFolder(segments[1]);
          const rawFile = segments[2];
          if (subFolder === 'lenh-cap-phep' && ALLOWED_PERMIT_JSON.has(rawFile)) {
            targetPath = resolveConfinedPath(this.storageRoot, folderName, subFolder, rawFile);
          } else {
            const safeFile = sanitizeStoredFileName(rawFile);
            const ext = path.extname(safeFile).toLowerCase();
            if (!ALLOWED_RESTORE_BINARY_EXTS.has(ext)) continue;
            targetPath = resolveConfinedPath(this.storageRoot, folderName, subFolder, safeFile);
          }
        }

        const buf = await zipObj.async('nodebuffer');
        if (buf.length > MAX_SERVER_UPLOAD_BYTES) {
          skippedFilesCount += 1;
          continue;
        }
        totalExtractedFiles += 1;
        totalExtractedBytes += buf.length;
        if (totalExtractedFiles > MAX_RESTORE_FILES || totalExtractedBytes > MAX_RESTORE_TOTAL_BYTES) {
          throw new Error('Tổng dung lượng giải nén vượt quá giới hạn an toàn của máy chủ (500 MB).');
        }

        if (!overwriteExisting && (await pathExists(targetPath))) {
          skippedFilesCount += 1;
          continue;
        }

        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.writeFile(targetPath, buf);
        restoredFolders.add(folderName);
        restoredFilesCount += 1;
      }
    }

    return {
      restoredFoldersCount: restoredFolders.size,
      restoredFilesCount,
      skippedFilesCount,
      restoredConfigsCount,
      hasDatabaseSnapshot: Boolean(databaseJson),
      databaseJson,
      preRestoreBackupId,
      manifest,
    };
  }

  public async restoreFromStoredBackup(
    rawBackupId: string,
    options: {
      actorEmail: string;
      actorName: string;
      overwriteExisting?: boolean;
      restoreDossierFiles?: boolean;
      restoreServerConfig?: boolean;
    }
  ): Promise<RestoreBackupResult | null> {
    const found = await this.getBackupArchiveForDownload(rawBackupId);
    if (!found) return null;
    return this.restoreFromZipBuffer(found.buffer, {
      ...options,
      createPreRestoreSnapshot: true,
    });
  }

  public async getScheduleConfig(): Promise<BackupScheduleConfig> {
    const saved = await readJsonSafe<Partial<BackupScheduleConfig>>(this.scheduleFilePath);
    if (!saved) return { ...DEFAULT_SCHEDULE_CONFIG };
    return {
      enabled: Boolean(saved.enabled),
      frequency: saved.frequency === 'WEEKLY' ? 'WEEKLY' : 'DAILY',
      runHour: Math.min(23, Math.max(0, Math.floor(Number(saved.runHour ?? 2)))),
      retentionCount: Math.min(30, Math.max(1, Math.floor(Number(saved.retentionCount ?? 7)))),
      lastRunAt: saved.lastRunAt || null,
      lastBackupId: saved.lastBackupId || null,
      lastError: saved.lastError || null,
      updatedAt: saved.updatedAt,
      updatedByEmail: saved.updatedByEmail,
    };
  }

  public async saveScheduleConfig(
    input: Partial<BackupScheduleConfig>,
    actorEmail: string
  ): Promise<BackupScheduleConfig> {
    await this.ensureDirs();
    const current = await this.getScheduleConfig();
    const next: BackupScheduleConfig = {
      ...current,
      enabled: Boolean(input.enabled),
      frequency: input.frequency === 'WEEKLY' ? 'WEEKLY' : 'DAILY',
      runHour: Math.min(23, Math.max(0, Math.floor(Number(input.runHour ?? current.runHour ?? 2)))),
      retentionCount: Math.min(
        30,
        Math.max(1, Math.floor(Number(input.retentionCount ?? current.retentionCount ?? 7)))
      ),
      updatedAt: new Date().toISOString(),
      updatedByEmail: actorEmail,
    };
    await writeJsonAtomic(this.scheduleFilePath, next);
    return next;
  }

  /**
   * Kiểm tra và chạy sao lưu định kỳ tự động nếu đến lịch, đồng thời dọn dẹp các bản tự động quá số lượng giữ lại.
   */
  public async maybeRunScheduledBackup(): Promise<SystemBackupRecord | null> {
    const cfg = await this.getScheduleConfig();
    if (!cfg.enabled) return null;

    const now = new Date();
    if (now.getHours() !== cfg.runHour) return null;

    const minIntervalMs =
      cfg.frequency === 'WEEKLY' ? 6.5 * 24 * 60 * 60 * 1000 : 20 * 60 * 60 * 1000;
    if (cfg.lastRunAt) {
      const lastMs = Date.parse(cfg.lastRunAt);
      if (Number.isFinite(lastMs) && now.getTime() - lastMs < minIntervalMs) {
        return null;
      }
    }

    try {
      const created = await this.createBackupArchive({
        scope: 'FULL',
        trigger: 'AUTO_SCHEDULE',
        createdByEmail: 'system-scheduler@vrsb',
        createdByName: 'Lịch sao lưu tự động trên Server',
        note: `Sao lưu tự động định kỳ (${cfg.frequency === 'WEEKLY' ? 'Hàng tuần' : 'Hàng ngày'} lúc ${String(
          cfg.runHour
        ).padStart(2, '0')}:00)`,
      });

      // Xoay vòng (rotation): chỉ giữ tối đa retentionCount bản sao lưu AUTO_SCHEDULE gần nhất
      const allBackups = await this.readIndex();
      const autoBackups = allBackups.filter((b) => b.trigger === 'AUTO_SCHEDULE');
      if (autoBackups.length > cfg.retentionCount) {
        const toDelete = autoBackups.slice(cfg.retentionCount);
        for (const old of toDelete) {
          await this.deleteBackup(old.backupId);
        }
      }

      await writeJsonAtomic(this.scheduleFilePath, {
        ...cfg,
        lastRunAt: now.toISOString(),
        lastBackupId: created.backupId,
        lastError: null,
      });

      return created;
    } catch (err: any) {
      await writeJsonAtomic(this.scheduleFilePath, {
        ...cfg,
        lastError: err?.message || 'Lỗi khi chạy sao lưu tự động.',
      }).catch(() => {});
      return null;
    }
  }
}
