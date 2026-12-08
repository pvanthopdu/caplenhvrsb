/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Archive,
  CheckCircle2,
  AlertTriangle,
  Download,
  Upload,
  Trash2,
  RefreshCw,
  Loader2,
  HardDrive,
  Database,
  FolderOpen,
  Clock,
  ShieldCheck,
  FileArchive,
  Search,
  RotateCcw,
  X,
} from 'lucide-react';
import { UserAccount } from '../types';
import { repository } from '../services/repository';
import { firestoreSyncService } from '../services/firestoreSyncService';
import { dossierArchiveService, ServerDossiersOverview } from '../services/dossierArchiveService';
import {
  BackupScheduleConfig,
  BackupScope,
  SystemBackupRecord,
  SystemBackupsOverview,
  systemBackupService,
} from '../services/systemBackupService';
import { formatDateTime } from '../utils/formatters';

interface AdminBackupPanelProps {
  currentUser: UserAccount;
  onDataRestored?: () => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const SCOPE_LABELS: Record<BackupScope, string> = {
  FULL: 'Trọn bộ (Dữ liệu + Hồ sơ)',
  DATABASE_ONLY: 'Chỉ dữ liệu hệ thống',
  DOSSIERS_ONLY: 'Chỉ kho thư mục hồ sơ',
  SELECTED_DOSSIERS: 'Hồ sơ chọn lọc',
};

const TRIGGER_BADGES: Record<
  SystemBackupRecord['trigger'],
  { label: string; className: string }
> = {
  MANUAL: { label: 'Thủ công', className: 'bg-blue-50 text-blue-800 border-blue-200' },
  AUTO_SCHEDULE: { label: 'Tự động', className: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
  PRE_RESTORE: { label: 'Chụp an toàn', className: 'bg-amber-50 text-amber-800 border-amber-200' },
};

export const AdminBackupPanel: React.FC<AdminBackupPanelProps> = ({
  currentUser,
  onDataRestored,
}) => {
  const [overview, setOverview] = useState<SystemBackupsOverview | null>(null);
  const [dossiersOverview, setDossiersOverview] = useState<ServerDossiersOverview | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isCreating, setIsCreating] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadingDossier, setDownloadingDossier] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Tùy chọn tạo bản sao lưu mới
  const [selectedScope, setSelectedScope] = useState<BackupScope>('FULL');
  const [backupNote, setBackupNote] = useState('');
  const [autoDownloadAfterCreate, setAutoDownloadAfterCreate] = useState(true);
  const [selectedTripNumbers, setSelectedTripNumbers] = useState<string[]>([]);
  const [dossierSearch, setDossierSearch] = useState('');

  // Lịch sao lưu tự động trên Server
  const [scheduleDraft, setScheduleDraft] = useState<BackupScheduleConfig>({
    enabled: false,
    frequency: 'DAILY',
    runHour: 2,
    retentionCount: 7,
  });
  const [isSavingSchedule, setIsSavingSchedule] = useState(false);

  // Hộp thoại khôi phục (từ bản trên Server hoặc từ tệp .zip/.json tải lên)
  const [restoreTarget, setRestoreTarget] = useState<
    | { mode: 'SERVER'; backup: SystemBackupRecord }
    | { mode: 'UPLOAD_ZIP'; file: File }
    | { mode: 'UPLOAD_JSON'; file: File }
    | null
  >(null);
  const [restoreDbFlag, setRestoreDbFlag] = useState(true);
  const [restoreFilesFlag, setRestoreFilesFlag] = useState(true);
  const [overwriteExistingFiles, setOverwriteExistingFiles] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);

  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const uploadRestoreInputRef = useRef<HTMLInputElement>(null);

  const loadAllData = async () => {
    setIsLoading(true);
    try {
      const [bkp, dossiers] = await Promise.all([
        systemBackupService.listBackups(),
        dossierArchiveService.listServerDossiers(),
      ]);
      setOverview(bkp);
      setScheduleDraft(bkp.schedule);
      if (dossiers) setDossiersOverview(dossiers);
    } catch (err: any) {
      setNotice({
        type: 'error',
        text: err?.message || 'Không thể tải thông tin sao lưu từ máy chủ.',
      });
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    void loadAllData();
  }, []);

  const filteredDossiers = useMemo(() => {
    const list = dossiersOverview?.dossiers || [];
    const q = dossierSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (d) =>
        d.tripNumber.toLowerCase().includes(q) ||
        d.folderName.toLowerCase().includes(q) ||
        (d.vesselName || '').toLowerCase().includes(q) ||
        (d.vesselRegNumber || '').toLowerCase().includes(q) ||
        (d.orderNumber || '').toLowerCase().includes(q)
    );
  }, [dossiersOverview, dossierSearch]);

  const toggleSelectDossier = (folderName: string) => {
    setSelectedTripNumbers((prev) =>
      prev.includes(folderName) ? prev.filter((item) => item !== folderName) : [...prev, folderName]
    );
  };

  const handleCreateBackup = async () => {
    if (selectedScope === 'SELECTED_DOSSIERS' && selectedTripNumbers.length === 0) {
      setNotice({
        type: 'error',
        text: 'Vui lòng tích chọn ít nhất 01 mã hồ sơ ở bảng kho hồ sơ bên dưới trước khi tạo bản sao lưu chọn lọc.',
      });
      return;
    }

    setIsCreating(true);
    setNotice(null);
    try {
      const includeDb = selectedScope === 'FULL' || selectedScope === 'DATABASE_ONLY';
      const databaseSnapshot = includeDb ? JSON.parse(repository.exportFullBackupJson()) : undefined;

      const created = await systemBackupService.createBackup({
        scope: selectedScope,
        note: backupNote.trim() || undefined,
        actorName: currentUser.fullName,
        databaseSnapshot,
        selectedTripNumbers:
          selectedScope === 'SELECTED_DOSSIERS' ? selectedTripNumbers : undefined,
      });

      repository.addAuditLog({
        userId: currentUser.id,
        userName: currentUser.fullName,
        userRole: currentUser.role,
        action: 'SAO_LƯU_HỆ_THỐNG',
        targetType: 'SYSTEM',
        details: `Tạo gói sao lưu ${created.backupId} (${SCOPE_LABELS[created.scope]}, ${created.dossierFoldersCount} thư mục hồ sơ, ${created.dossierFilesCount} tệp, ${formatBytes(created.sizeBytes)}).`,
      });

      setBackupNote('');
      await loadAllData();

      if (autoDownloadAfterCreate) {
        await systemBackupService.downloadBackupZip(created.backupId, created.fileName);
      }

      setNotice({
        type: 'success',
        text: `Đã tạo gói sao lưu ${created.fileName} (${formatBytes(created.sizeBytes)}, gồm ${created.tripsCount} hồ sơ chuyến & ${created.dossierFoldersCount} thư mục hồ sơ / ${created.dossierFilesCount} tệp)${
          autoDownloadAfterCreate ? ' và đã tải về máy.' : ' trên máy chủ.'
        }`,
      });
    } catch (err: any) {
      setNotice({
        type: 'error',
        text: err?.message || 'Không thể tạo gói sao lưu dữ liệu và hồ sơ.',
      });
    } finally {
      setIsCreating(false);
    }
  };

  const handleExportQuickJson = () => {
    try {
      const jsonContent = repository.exportFullBackupJson();
      const blob = new Blob([jsonContent], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `VRSB_QuangNgai_Data_${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice({
        type: 'success',
        text: 'Đã xuất nhanh tệp dữ liệu nghiệp vụ (.json) về máy quản trị viên.',
      });
    } catch (err: any) {
      setNotice({
        type: 'error',
        text: err?.message || 'Không thể xuất tệp dữ liệu JSON.',
      });
    }
  };

  const handleDownloadBackup = async (backup: SystemBackupRecord) => {
    setDownloadingId(backup.backupId);
    setNotice(null);
    try {
      await systemBackupService.downloadBackupZip(backup.backupId, backup.fileName);
    } catch (err: any) {
      setNotice({
        type: 'error',
        text: err?.message || 'Không thể tải tệp sao lưu về máy.',
      });
    } finally {
      setDownloadingId(null);
    }
  };

  const handleDownloadSingleDossier = async (tripNumber: string) => {
    setDownloadingDossier(tripNumber);
    setNotice(null);
    try {
      await systemBackupService.downloadSingleDossierZip(tripNumber);
      setNotice({
        type: 'success',
        text: `Đã tải trọn bộ gói hồ sơ ${tripNumber} (.zip) gồm giấy tờ, giấy phép và dữ liệu hồ sơ.`,
      });
    } catch (err: any) {
      setNotice({
        type: 'error',
        text: err?.message || `Không thể xuất gói hồ sơ ${tripNumber}.`,
      });
    } finally {
      setDownloadingDossier(null);
    }
  };

  const handleDeleteBackup = async (backupId: string) => {
    setDeletingId(backupId);
    setNotice(null);
    try {
      await systemBackupService.deleteBackup(backupId);
      setConfirmDeleteId(null);
      await loadAllData();
      setNotice({
        type: 'success',
        text: `Đã xóa bản sao lưu ${backupId} khỏi máy chủ.`,
      });
    } catch (err: any) {
      setNotice({
        type: 'error',
        text: err?.message || 'Không thể xóa bản sao lưu trên máy chủ.',
      });
    } finally {
      setDeletingId(null);
    }
  };

  const handleSaveSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingSchedule(true);
    setNotice(null);
    try {
      const saved = await systemBackupService.saveSchedule({
        enabled: scheduleDraft.enabled,
        frequency: scheduleDraft.frequency,
        runHour: scheduleDraft.runHour,
        retentionCount: scheduleDraft.retentionCount,
      });
      setScheduleDraft(saved);
      repository.addAuditLog({
        userId: currentUser.id,
        userName: currentUser.fullName,
        userRole: currentUser.role,
        action: 'CẬP_NHẬT_LỊCH_SAO_LƯU',
        targetType: 'SYSTEM',
        details: `Cập nhật lịch sao lưu tự động: ${saved.enabled ? 'BẬT' : 'TẮT'}, tần suất ${
          saved.frequency === 'WEEKLY' ? 'Hàng tuần' : 'Hàng ngày'
        } lúc ${String(saved.runHour).padStart(2, '0')}:00, giữ tối đa ${saved.retentionCount} bản.`,
      });
      await loadAllData();
      setNotice({
        type: 'success',
        text: `Đã lưu lịch sao lưu tự động trên Server (${
          saved.enabled
            ? `${saved.frequency === 'WEEKLY' ? 'Hàng tuần' : 'Hàng ngày'} lúc ${String(
                saved.runHour
              ).padStart(2, '0')}:00, giữ ${saved.retentionCount} bản gần nhất`
            : 'Đang tắt'
        }).`,
      });
    } catch (err: any) {
      setNotice({
        type: 'error',
        text: err?.message || 'Không thể lưu lịch sao lưu tự động.',
      });
    } finally {
      setIsSavingSchedule(false);
    }
  };

  const handlePickUploadRestoreFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.zip')) {
      setRestoreDbFlag(true);
      setRestoreFilesFlag(true);
      setOverwriteExistingFiles(false);
      setRestoreTarget({ mode: 'UPLOAD_ZIP', file });
    } else if (lower.endsWith('.json')) {
      setRestoreDbFlag(true);
      setRestoreFilesFlag(false);
      setOverwriteExistingFiles(false);
      setRestoreTarget({ mode: 'UPLOAD_JSON', file });
    } else {
      setNotice({
        type: 'error',
        text: 'Chỉ hỗ trợ khôi phục từ tệp gói sao lưu (.zip) hoặc tệp dữ liệu (.json).',
      });
    }
  };

  const handleExecuteRestore = async () => {
    if (!restoreTarget) return;
    setIsRestoring(true);
    setNotice(null);
    try {
      if (restoreTarget.mode === 'UPLOAD_JSON') {
        const text = await restoreTarget.file.text();
        const res = repository.importFullBackupJson(text, currentUser);
        if (!res.success) {
          throw new Error(res.error || 'Tệp sao lưu JSON không hợp lệ.');
        }
        await firestoreSyncService.forcePushAllWritableBuckets();
        setRestoreTarget(null);
        await loadAllData();
        onDataRestored?.();
        setNotice({
          type: 'success',
          text: `Đã khôi phục dữ liệu (${res.tripsCount ?? 0} hồ sơ chuyến, ${
            res.dossiersCount ?? 0
          } hồ sơ đến) và đồng bộ lên Firestore.`,
        });
        return;
      }

      const result =
        restoreTarget.mode === 'SERVER'
          ? await systemBackupService.restoreFromStoredBackup(restoreTarget.backup.backupId, {
              actorName: currentUser.fullName,
              overwriteExisting: overwriteExistingFiles,
              restoreDossierFiles: restoreFilesFlag,
              restoreServerConfig: restoreFilesFlag,
            })
          : await systemBackupService.restoreFromUploadedZip(restoreTarget.file, {
              actorName: currentUser.fullName,
              overwriteExisting: overwriteExistingFiles,
              restoreDossierFiles: restoreFilesFlag,
              restoreServerConfig: restoreFilesFlag,
            });

      let dbSummary = '';
      if (restoreDbFlag && result.databaseJson) {
        const importRes = repository.importFullBackupJson(result.databaseJson, currentUser);
        if (!importRes.success) {
          throw new Error(
            importRes.error || 'Đã khôi phục tệp hồ sơ nhưng dữ liệu JSON bên trong không hợp lệ.'
          );
        }
        await firestoreSyncService.forcePushAllWritableBuckets();
        dbSummary = ` • Khôi phục ${importRes.tripsCount ?? 0} hồ sơ chuyến vào CSDL & đồng bộ Firestore`;
      }

      setRestoreTarget(null);
      await loadAllData();
      onDataRestored?.();

      setNotice({
        type: 'success',
        text: `Khôi phục thành công: ${result.restoredFoldersCount} thư mục hồ sơ (${result.restoredFilesCount} tệp${
          result.skippedFilesCount > 0 ? `, giữ nguyên ${result.skippedFilesCount} tệp sẵn có` : ''
        })${dbSummary}.${
          result.preRestoreBackupId
            ? ` Hệ thống đã tự tạo bản chụp an toàn ${result.preRestoreBackupId} trước khi khôi phục.`
            : ''
        }`,
      });
    } catch (err: any) {
      setNotice({
        type: 'error',
        text: err?.message || 'Khôi phục từ bản sao lưu thất bại.',
      });
    } finally {
      setIsRestoring(false);
    }
  };

  if (currentUser.role !== 'ADMIN') {
    return (
      <div className="p-6 rounded-2xl bg-red-50 border border-red-200 text-red-900 text-xs font-bold flex items-center gap-2">
        <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
        <span>Chỉ tài khoản Quản trị hệ thống mới có quyền truy cập chức năng sao lưu dữ liệu và hồ sơ.</span>
      </div>
    );
  }

  return (
    <div className="space-y-6 text-xs">
      {/* THÔNG BÁO TRẠNG THÁI */}
      {notice && (
        <div
          className={`p-3.5 rounded-2xl border flex items-start justify-between gap-3 ${
            notice.type === 'error'
              ? 'bg-red-50 border-red-300 text-red-950'
              : 'bg-emerald-50 border-emerald-300 text-emerald-950'
          }`}
        >
          <div className="flex items-start gap-2.5">
            {notice.type === 'error' ? (
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            )}
            <p className="font-semibold leading-relaxed">{notice.text}</p>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-slate-500 hover:text-slate-800 cursor-pointer"
            aria-label="Đóng thông báo"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 4 THẺ TỔNG QUAN HIỆN TRẠNG SAO LƯU */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5 tabular-nums">
        <div className="p-4 rounded-2xl bg-[#f4f8ff] border border-[#dce8f7]">
          <div className="flex items-center justify-between text-[#0b4ea8] mb-1">
            <span className="font-bold uppercase text-[10px]">Cơ sở dữ liệu nghiệp vụ</span>
            <Database className="w-4 h-4" />
          </div>
          <p className="text-lg font-black text-[#07244d]">
            {repository.getTrips().length} chuyến
          </p>
          <p className="text-[11px] text-slate-600 mt-0.5">
            {repository.getVessels().length} tàu • {repository.getCrew().length} thuyền viên •{' '}
            {repository.getIncomingDossiers().length} sổ đến
          </p>
        </div>

        <div className="p-4 rounded-2xl bg-[#f4f8ff] border border-[#dce8f7]">
          <div className="flex items-center justify-between text-[#0b4ea8] mb-1">
            <span className="font-bold uppercase text-[10px]">Kho thư mục hồ sơ Server</span>
            <FolderOpen className="w-4 h-4" />
          </div>
          <p className="text-lg font-black text-[#07244d]">
            {overview?.dossiersSummary.totalFolders ?? dossiersOverview?.totalFolders ?? 0} thư mục
          </p>
          <p className="text-[11px] text-slate-600 mt-0.5">
            {overview?.dossiersSummary.totalFiles ?? dossiersOverview?.totalFiles ?? 0} tệp •{' '}
            {formatBytes(
              overview?.dossiersSummary.totalSizeBytes ?? dossiersOverview?.totalSizeBytes ?? 0
            )}
          </p>
        </div>

        <div className="p-4 rounded-2xl bg-[#f4f8ff] border border-[#dce8f7]">
          <div className="flex items-center justify-between text-[#0b4ea8] mb-1">
            <span className="font-bold uppercase text-[10px]">Bản sao lưu trên Server</span>
            <FileArchive className="w-4 h-4" />
          </div>
          <p className="text-lg font-black text-[#07244d]">
            {overview?.totalBackups ?? 0} gói (.zip)
          </p>
          <p className="text-[11px] text-slate-600 mt-0.5">
            Tổng dung lượng: {formatBytes(overview?.totalSizeBytes ?? 0)}
          </p>
        </div>

        <div className="p-4 rounded-2xl bg-[#f4f8ff] border border-[#dce8f7]">
          <div className="flex items-center justify-between text-[#0b4ea8] mb-1">
            <span className="font-bold uppercase text-[10px]">Lịch sao lưu tự động</span>
            <Clock className="w-4 h-4" />
          </div>
          <p
            className={`text-lg font-black ${
              overview?.schedule.enabled ? 'text-emerald-700' : 'text-slate-500'
            }`}
          >
            {overview?.schedule.enabled ? 'Đang bật' : 'Đang tắt'}
          </p>
          <p className="text-[11px] text-slate-600 mt-0.5">
            {overview?.schedule.enabled
              ? `${overview.schedule.frequency === 'WEEKLY' ? 'Hàng tuần' : 'Hàng ngày'} lúc ${String(
                  overview.schedule.runHour
                ).padStart(2, '0')}:00 (giữ ${overview.schedule.retentionCount} bản)`
              : 'Khuyên bật sao lưu tự động ban đêm'}
          </p>
        </div>
      </div>

      {/* KHỐI 1: TẠO GÓI SAO LƯU MỚI & KHÔI PHỤC TỪ TỆP */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="lg:col-span-2 p-5 rounded-2xl bg-white border border-[#dce8f7] space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
            <div>
              <h3 className="text-sm font-black text-[#07244d] flex items-center gap-2">
                <Archive className="w-4 h-4 text-[#0d62e8]" />
                <span>Tạo bản sao lưu dữ liệu &amp; hồ sơ (.zip)</span>
              </h3>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Đóng gói toàn bộ dữ liệu nghiệp vụ, cấu hình máy chủ và ảnh/PDF giấy tờ, giấy phép rời cảng thành 01 tệp nén chuẩn có mã kiểm tra toàn vẹn SHA-256.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadAllData()}
              disabled={isLoading}
              className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span>Làm mới</span>
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {(
              [
                {
                  id: 'FULL' as BackupScope,
                  title: 'Trọn bộ hệ thống (Khuyên dùng)',
                  desc: 'Toàn bộ CSDL, danh mục, nhật ký, cấu hình + tất cả thư mục ảnh/PDF hồ sơ trên Server.',
                },
                {
                  id: 'DOSSIERS_ONLY' as BackupScope,
                  title: 'Chỉ kho thư mục hồ sơ trên Server',
                  desc: 'Toàn bộ ảnh giấy tờ (giay-to/) và giấy phép (lenh-cap-phep/) trong ho-so-chuyen/.',
                },
                {
                  id: 'DATABASE_ONLY' as BackupScope,
                  title: 'Chỉ dữ liệu nghiệp vụ & cấu hình',
                  desc: 'Hồ sơ chuyến, sổ đến, tàu, thuyền viên, người dùng, ca trực, quy tắc và cấu hình.',
                },
                {
                  id: 'SELECTED_DOSSIERS' as BackupScope,
                  title: `Sao lưu hồ sơ chọn lọc (${selectedTripNumbers.length} đã chọn)`,
                  desc: 'Tích chọn các mã hồ sơ cụ thể ở bảng phía dưới để đóng gói thành 01 tệp .zip.',
                },
              ] as const
            ).map((opt) => {
              const active = selectedScope === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSelectedScope(opt.id)}
                  className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                    active
                      ? 'bg-blue-50/80 border-blue-500 ring-1 ring-blue-500'
                      : 'bg-slate-50/60 border-slate-200 hover:bg-slate-100/80'
                  }`}
                >
                  <p className={`font-extrabold ${active ? 'text-[#072b61]' : 'text-slate-800'}`}>
                    {opt.title}
                  </p>
                  <p className="text-[11px] text-slate-600 mt-0.5 leading-snug">{opt.desc}</p>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
            <div>
              <label className="block font-bold text-slate-700 mb-1">
                Ghi chú bản sao lưu (tùy chọn)
              </label>
              <input
                type="text"
                maxLength={250}
                value={backupNote}
                onChange={(e) => setBackupNote(e.target.value)}
                placeholder="VD: Sao lưu định kỳ cuối tuần / Trước khi bảo trì server"
                className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
              />
            </div>
            <label className="flex items-center gap-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={autoDownloadAfterCreate}
                onChange={(e) => setAutoDownloadAfterCreate(e.target.checked)}
                className="rounded border-slate-300"
              />
              <span className="font-semibold text-slate-700">
                Tải ngay tệp .zip về máy tính sau khi lưu trên Server
              </span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => void handleCreateBackup()}
              disabled={isCreating}
              className="px-4 py-2.5 bg-[#072b61] hover:bg-[#0c4a9c] disabled:opacity-60 text-white rounded-xl font-extrabold flex items-center gap-2 cursor-pointer shadow-xs transition"
            >
              {isCreating ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Archive className="w-4 h-4" />
              )}
              <span>{isCreating ? 'Đang đóng gói sao lưu...' : 'Tạo gói sao lưu (.zip)'}</span>
            </button>

            <button
              type="button"
              onClick={handleExportQuickJson}
              className="px-3.5 py-2.5 bg-white hover:bg-slate-50 text-[#072b61] border border-[#cfe0f5] rounded-xl font-bold flex items-center gap-1.5 cursor-pointer transition"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Xuất nhanh dữ liệu (.json)</span>
            </button>

            <input
              ref={uploadRestoreInputRef}
              type="file"
              accept=".zip,.json,application/zip,application/json"
              onChange={handlePickUploadRestoreFile}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => uploadRestoreInputRef.current?.click()}
              className="px-3.5 py-2.5 bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-300 rounded-xl font-bold flex items-center gap-1.5 cursor-pointer transition"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Khôi phục từ tệp máy tính (.zip / .json)</span>
            </button>
          </div>

          <div className="p-3 rounded-xl bg-blue-50/60 border border-blue-200/80 text-[11px] text-blue-950 flex items-start gap-2">
            <ShieldCheck className="w-4 h-4 text-blue-700 shrink-0 mt-0.5" />
            <p className="leading-relaxed">
              <strong>Bảo mật sao lưu:</strong> Gói sao lưu lưu tại{' '}
              <code className="px-1 py-0.5 bg-white border border-blue-200 rounded font-mono text-[10px]">
                {overview?.backupsDir || 'data/ho-so-chuyen/_backups'}
              </code>
              , chỉ tài khoản Quản trị hệ thống được phép truy cập, tự động loại bỏ mật khẩu tài khoản và không bao giờ chứa khóa API hay bí mật máy chủ.
            </p>
          </div>
        </div>

        {/* KHỐI 2: LỊCH SAO LƯU TỰ ĐỘNG ĐỊNH KỲ TRÊN SERVER */}
        <form
          onSubmit={handleSaveSchedule}
          className="p-5 rounded-2xl bg-[#f8fbff] border border-[#dce8f7] flex flex-col justify-between space-y-4"
        >
          <div className="space-y-3.5">
            <div className="border-b border-[#dce8f7] pb-3">
              <h3 className="text-sm font-black text-[#07244d] flex items-center gap-2">
                <Clock className="w-4 h-4 text-[#0d62e8]" />
                <span>Lịch sao lưu tự động trên Server</span>
              </h3>
              <p className="text-[11px] text-slate-600 mt-0.5">
                Tự động chụp trọn bộ kho hồ sơ &amp; cấu hình định kỳ và xoay vòng xóa bản tự động cũ để tránh đầy ổ cứng.
              </p>
            </div>

            <label className="flex items-center justify-between p-3 rounded-xl bg-white border border-slate-200 cursor-pointer">
              <div>
                <p className="font-extrabold text-slate-900">Bật sao lưu tự động</p>
                <p className="text-[10px] text-slate-500">Chạy nền trực tiếp trên máy chủ Node.js</p>
              </div>
              <input
                type="checkbox"
                checked={scheduleDraft.enabled}
                onChange={(e) => setScheduleDraft({ ...scheduleDraft, enabled: e.target.checked })}
                className="w-4 h-4 accent-blue-600"
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-bold text-slate-700 mb-1">Tần suất</label>
                <select
                  value={scheduleDraft.frequency}
                  onChange={(e) =>
                    setScheduleDraft({
                      ...scheduleDraft,
                      frequency: e.target.value === 'WEEKLY' ? 'WEEKLY' : 'DAILY',
                    })
                  }
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white font-semibold"
                >
                  <option value="DAILY">Hàng ngày</option>
                  <option value="WEEKLY">Hàng tuần</option>
                </select>
              </div>
              <div>
                <label className="block font-bold text-slate-700 mb-1">Giờ chạy (0–23h)</label>
                <input
                  type="number"
                  min={0}
                  max={23}
                  value={scheduleDraft.runHour}
                  onChange={(e) =>
                    setScheduleDraft({
                      ...scheduleDraft,
                      runHour: Math.min(23, Math.max(0, Number(e.target.value) || 0)),
                    })
                  }
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white font-mono font-bold"
                />
              </div>
            </div>

            <div>
              <label className="block font-bold text-slate-700 mb-1">
                Số bản tự động giữ lại gần nhất (1–30 bản)
              </label>
              <input
                type="number"
                min={1}
                max={30}
                value={scheduleDraft.retentionCount}
                onChange={(e) =>
                  setScheduleDraft({
                    ...scheduleDraft,
                    retentionCount: Math.min(30, Math.max(1, Number(e.target.value) || 7)),
                  })
                }
                className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white font-mono font-bold"
              />
              <p className="text-[10px] text-slate-500 mt-1">
                Các bản sao lưu thủ công không bị tự động xóa bởi cơ chế xoay vòng này.
              </p>
            </div>

            {overview?.schedule.lastRunAt && (
              <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-[11px] text-emerald-900">
                <p className="font-bold">Lần chạy tự động gần nhất:</p>
                <p className="font-mono">{formatDateTime(overview.schedule.lastRunAt)}</p>
              </div>
            )}
            {overview?.schedule.lastError && (
              <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-[11px] text-red-900">
                <p className="font-bold">Lỗi lần chạy gần nhất:</p>
                <p>{overview.schedule.lastError}</p>
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={isSavingSchedule}
            className="w-full px-4 py-2.5 bg-[#0d62e8] hover:bg-[#084fc0] disabled:opacity-60 text-white rounded-xl font-extrabold cursor-pointer shadow-xs transition flex items-center justify-center gap-2"
          >
            {isSavingSchedule && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>Lưu cấu hình lịch tự động</span>
          </button>
        </form>
      </div>

      {/* KHỐI 3: LỊCH SỬ CÁC BẢN SAO LƯU ĐANG LƯU TRÊN SERVER */}
      <div className="p-5 rounded-2xl bg-white border border-[#dce8f7] space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-sm font-black text-[#07244d] flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-[#0d62e8]" />
              <span>Danh sách bản sao lưu đang lưu trên Server ({overview?.backups.length ?? 0})</span>
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Tải bản sao lưu về máy tính/ổ cứng ngoài định kỳ hoặc khôi phục lại dữ liệu &amp; hồ sơ khi cần.
            </p>
          </div>
        </div>

        {isLoading ? (
          <div className="py-8 flex items-center justify-center gap-2 text-slate-500">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Đang tải danh sách bản sao lưu...</span>
          </div>
        ) : !overview || overview.backups.length === 0 ? (
          <div className="py-8 px-4 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-center text-slate-500">
            Chưa có bản sao lưu nào trên Server. Bấm <strong>Tạo gói sao lưu (.zip)</strong> ở trên để tạo bản sao lưu đầu tiên.
          </div>
        ) : (
          <div className="overflow-x-auto border border-[#dce8f7] rounded-xl">
            <table className="w-full min-w-[820px] text-left text-[11px]">
              <thead className="bg-[#edf4fe] text-[#07244d] uppercase text-[10px] font-extrabold border-b border-[#dce8f7]">
                <tr>
                  <th className="py-2.5 px-3">Bản sao lưu / Thời điểm</th>
                  <th className="py-2.5 px-3">Phạm vi &amp; Nguồn</th>
                  <th className="py-2.5 px-3">Nội dung đóng gói</th>
                  <th className="py-2.5 px-3 text-right">Dung lượng</th>
                  <th className="py-2.5 px-3 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {overview.backups.map((b) => {
                  const badge = TRIGGER_BADGES[b.trigger] || TRIGGER_BADGES.MANUAL;
                  return (
                    <tr key={b.backupId} className="hover:bg-slate-50/80">
                      <td className="py-2.5 px-3">
                        <p className="font-mono font-bold text-[#072b61]">{b.fileName}</p>
                        <p className="text-[10px] text-slate-500">
                          {formatDateTime(b.createdAt)} • {b.createdByName}
                        </p>
                        {b.note && (
                          <p className="text-[10px] text-slate-700 italic mt-0.5">{b.note}</p>
                        )}
                        <p className="text-[9.5px] font-mono text-slate-400 mt-0.5">
                          SHA-256: {b.sha256.slice(0, 16)}…
                        </p>
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`inline-block px-2 py-0.5 rounded-md border text-[10px] font-bold ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                        <p className="font-bold text-slate-800 mt-1">{SCOPE_LABELS[b.scope]}</p>
                      </td>
                      <td className="py-2.5 px-3 tabular-nums text-slate-700">
                        {b.hasDatabaseSnapshot ? (
                          <p className="font-semibold text-blue-800">
                            CSDL: {b.tripsCount} chuyến, {b.vesselsCount} tàu, {b.crewCount} TV
                          </p>
                        ) : (
                          <p className="text-slate-400">Không kèm CSDL</p>
                        )}
                        <p>
                          Hồ sơ Server: <strong>{b.dossierFoldersCount}</strong> thư mục /{' '}
                          <strong>{b.dossierFilesCount}</strong> tệp
                        </p>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-800 whitespace-nowrap">
                        {formatBytes(b.sizeBytes)}
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={downloadingId === b.backupId}
                            onClick={() => void handleDownloadBackup(b)}
                            className="px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white rounded-lg font-bold inline-flex items-center gap-1 cursor-pointer"
                          >
                            {downloadingId === b.backupId ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Download className="w-3 h-3" />
                            )}
                            <span>Tải .zip</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              setRestoreDbFlag(b.hasDatabaseSnapshot);
                              setRestoreFilesFlag(b.dossierFoldersCount > 0);
                              setOverwriteExistingFiles(false);
                              setRestoreTarget({ mode: 'SERVER', backup: b });
                            }}
                            className="px-2.5 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-300 rounded-lg font-bold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Khôi phục</span>
                          </button>

                          {confirmDeleteId === b.backupId ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                disabled={deletingId === b.backupId}
                                onClick={() => void handleDeleteBackup(b.backupId)}
                                className="px-2 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-lg font-bold cursor-pointer"
                              >
                                {deletingId === b.backupId ? '...' : 'Xóa thật'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="px-2 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg font-bold cursor-pointer"
                              >
                                Hủy
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(b.backupId)}
                              className="p-1.5 text-slate-500 hover:text-red-600 hover:bg-red-50 rounded-lg cursor-pointer"
                              title="Xóa bản sao lưu này khỏi máy chủ"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* KHỐI 4: SAO LƯU / TẢI GÓI RIÊNG LẺ THEO TỪNG MÃ HỒ SƠ */}
      <div className="p-5 rounded-2xl bg-white border border-[#dce8f7] space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-sm font-black text-[#07244d] flex items-center gap-2">
              <FolderOpen className="w-4 h-4 text-amber-500" />
              <span>Kho hồ sơ trên Server — Chọn sao lưu gộp hoặc tải riêng từng hồ sơ (.zip)</span>
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Tích chọn nhiều hồ sơ để dùng chế độ &ldquo;Sao lưu hồ sơ chọn lọc&rdquo;, hoặc bấm <strong>Tải gói .zip</strong> cho từng mã hồ sơ cụ thể.
            </p>
          </div>
          <div className="relative w-full sm:w-72">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={dossierSearch}
              onChange={(e) => setDossierSearch(e.target.value)}
              placeholder="Tìm mã hồ sơ, tên tàu, số lệnh..."
              className="w-full pl-8 pr-3 py-1.5 border border-slate-300 rounded-xl bg-white text-xs"
            />
          </div>
        </div>

        {filteredDossiers.length === 0 ? (
          <p className="text-[11px] text-slate-500 italic py-4 text-center">
            Không có thư mục hồ sơ nào khớp điều kiện tìm kiếm trên Server.
          </p>
        ) : (
          <div className="overflow-x-auto border border-[#dce8f7] rounded-xl max-h-72 overflow-y-auto">
            <table className="w-full min-w-[700px] text-left text-[11px]">
              <thead className="bg-[#f8fbff] text-slate-600 font-bold uppercase text-[10px] border-b border-[#dce8f7] sticky top-0">
                <tr>
                  <th className="py-2 px-3 w-10 text-center">Chọn</th>
                  <th className="py-2 px-3">Mã hồ sơ (Thư mục)</th>
                  <th className="py-2 px-3">Phương tiện</th>
                  <th className="py-2 px-3">Số hiệu giấy phép</th>
                  <th className="py-2 px-3 text-center">Giấy tờ / Lệnh</th>
                  <th className="py-2 px-3 text-right">Dung lượng</th>
                  <th className="py-2 px-3 text-right">Xuất riêng</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredDossiers.map((d) => {
                  const checked = selectedTripNumbers.includes(d.folderName);
                  return (
                    <tr key={d.folderName} className="hover:bg-slate-50">
                      <td className="py-2 px-3 text-center">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSelectDossier(d.folderName)}
                          className="accent-blue-600 cursor-pointer"
                        />
                      </td>
                      <td className="py-2 px-3 font-mono font-bold text-[#0b4ea8]">
                        {d.folderName}/
                      </td>
                      <td className="py-2 px-3 font-semibold text-slate-800">
                        {d.vesselName || '—'} {d.vesselRegNumber ? `(${d.vesselRegNumber})` : ''}
                      </td>
                      <td className="py-2 px-3 font-mono text-slate-700">
                        {d.orderNumber || 'Chưa cấp'}
                      </td>
                      <td className="py-2 px-3 text-center tabular-nums">
                        <span className="font-bold text-blue-700">{d.documentsCount}</span> /{' '}
                        <span className="font-bold text-teal-700">{d.ordersCount}</span>
                      </td>
                      <td className="py-2 px-3 text-right font-mono text-slate-600">
                        {formatBytes(d.totalSizeBytes)}
                      </td>
                      <td className="py-2 px-3 text-right">
                        <button
                          type="button"
                          disabled={downloadingDossier === d.folderName}
                          onClick={() => void handleDownloadSingleDossier(d.folderName)}
                          className="px-2.5 py-1 bg-slate-100 hover:bg-blue-600 hover:text-white text-slate-800 rounded-lg font-bold inline-flex items-center gap-1 cursor-pointer transition"
                        >
                          {downloadingDossier === d.folderName ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Download className="w-3 h-3" />
                          )}
                          <span>Tải .zip</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* MODAL XÁC NHẬN KHÔI PHỤC DỮ LIỆU & HỒ SƠ */}
      {restoreTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs">
          <div className="bg-white rounded-3xl max-w-lg w-full p-6 shadow-2xl border border-slate-200 space-y-4 text-xs">
            <div className="flex items-center gap-2.5 text-amber-800 font-extrabold text-sm">
              <RotateCcw className="w-5 h-5 text-amber-600 shrink-0" />
              <span>Xác nhận khôi phục dữ liệu &amp; hồ sơ</span>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
              <p className="font-bold text-slate-900">
                Nguồn khôi phục:{' '}
                <span className="font-mono text-blue-800">
                  {restoreTarget.mode === 'SERVER'
                    ? restoreTarget.backup.fileName
                    : restoreTarget.file.name}
                </span>
              </p>
              <p className="text-[11px] text-slate-600">
                Trước khi khôi phục tệp trên Server, hệ thống tự động tạo một bản chụp an toàn (PRE_RESTORE) để bạn có thể quay lại nếu cần.
              </p>
            </div>

            {restoreTarget.mode !== 'UPLOAD_JSON' && (
              <div className="space-y-2.5">
                <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 bg-white cursor-pointer">
                  <input
                    type="checkbox"
                    checked={restoreDbFlag}
                    onChange={(e) => setRestoreDbFlag(e.target.checked)}
                    className="mt-0.5 accent-blue-600"
                  />
                  <div>
                    <p className="font-bold text-slate-900">
                      Khôi phục dữ liệu hệ thống (Hồ sơ chuyến, tàu, thuyền viên, cấu hình) &amp; đồng bộ Firestore
                    </p>
                    <p className="text-[10.5px] text-slate-500">
                      Chỉ áp dụng nếu gói sao lưu có kèm tệp database/system-database.json.
                    </p>
                  </div>
                </label>

                <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 bg-white cursor-pointer">
                  <input
                    type="checkbox"
                    checked={restoreFilesFlag}
                    onChange={(e) => setRestoreFilesFlag(e.target.checked)}
                    className="mt-0.5 accent-blue-600"
                  />
                  <div>
                    <p className="font-bold text-slate-900">
                      Khôi phục thư mục tệp hồ sơ (ảnh giấy tờ, giấy phép PDF) lên Server
                    </p>
                    <p className="text-[10.5px] text-slate-500">
                      Giải nén an toàn vào thư mục lưu trữ hồ sơ theo từng mã hồ sơ.
                    </p>
                  </div>
                </label>

                {restoreFilesFlag && (
                  <label className="flex items-start gap-2.5 p-3 rounded-xl border border-amber-200 bg-amber-50/70 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={overwriteExistingFiles}
                      onChange={(e) => setOverwriteExistingFiles(e.target.checked)}
                      className="mt-0.5 accent-amber-600"
                    />
                    <div>
                      <p className="font-bold text-amber-950">
                        Ghi đè các tệp đã tồn tại trên Server
                      </p>
                      <p className="text-[10.5px] text-amber-800">
                        Nếu không chọn, hệ thống chỉ bổ sung các tệp còn thiếu và giữ nguyên tệp hiện có.
                      </p>
                    </div>
                  </label>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={isRestoring}
                onClick={() => setRestoreTarget(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold cursor-pointer"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                disabled={
                  isRestoring ||
                  (restoreTarget.mode !== 'UPLOAD_JSON' && !restoreDbFlag && !restoreFilesFlag)
                }
                onClick={() => void handleExecuteRestore()}
                className="px-4 py-2 bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white rounded-xl font-extrabold cursor-pointer flex items-center gap-1.5"
              >
                {isRestoring && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{isRestoring ? 'Đang khôi phục...' : 'Xác nhận khôi phục'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
