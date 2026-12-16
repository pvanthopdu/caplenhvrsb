/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { UserAccount } from '../types';
import { repository } from '../services/repository';
import { DigitalOrderA4 } from '../components/DigitalOrderA4';
import {
  getUserAccessibleVesselIds,
  isTripAccessibleToUser,
  normalizeStatus,
} from '../utils/userPermissions';
import {
  ArrowLeft,
  AlertTriangle,
  FileCheck,
  Download,
  Lock,
  Loader2,
} from 'lucide-react';
import { CoastalPageHero } from '../components/CoastalPageHero';
import {
  downloadResolvedPermitFile,
  downloadResolvedPermitPdf,
  ResolvedIssuedPermitFile,
  resolveIssuedPermitFile,
} from '../services/issuedPermitSyncService';
import { PdfCanvasViewer } from '../components/PdfCanvasViewer';

interface IssuedOrderViewPageProps {
  tripId: string;
  currentUser: UserAccount;
  onNavigate: (page: string, tripId?: string) => void;
}

export const IssuedOrderViewPage: React.FC<IssuedOrderViewPageProps> = ({
  tripId,
  currentUser,
  onNavigate,
}) => {
  const [, setRepoTick] = useState(0);
  const [resolvedFile, setResolvedFile] = useState<ResolvedIssuedPermitFile | null>(null);
  const [isLoadingFile, setIsLoadingFile] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  useEffect(() => {
    return repository.subscribe(() => setRepoTick((t) => t + 1));
  }, []);

  const trip = repository.getTripById(tripId);
  const st = trip ? normalizeStatus(trip.status) : 'NHAP';
  const isDraftForSignature = [
    'NHAP',
    'CHO_KIEM_TRA',
    'TRA_CHU_TAU',
    'KHONG_CHAP_THUAN',
    'DA_CHAP_THUAN',
    'CHO_SO_XU_LY',
    'TRA_BQL_CANG',
    'TAM_DUNG_THOI_TIET',
    'DA_DUYET',
    'DANG_TRINH_OFFICE',
    'OFFICE_TRA_LAI',
  ].includes(st);

  useEffect(() => {
    if (!trip || isDraftForSignature) {
      setResolvedFile(null);
      return;
    }

    let cancelled = false;
    let activeCleanup: (() => void) | null = null;
    setIsLoadingFile(true);
    setDownloadError(null);

    resolveIssuedPermitFile(trip)
      .then((res) => {
        if (cancelled) {
          res?.cleanup();
          return;
        }
        activeCleanup = res?.cleanup ?? null;
        setResolvedFile(res);
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedFile(null);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingFile(false);
      });

    return () => {
      cancelled = true;
      activeCleanup?.();
    };
  }, [
    trip?.id,
    trip?.issuedPdfUrl,
    trip?.issuedPdfServerPath,
    trip?.officeSubmissionRecord?.issuedPdfUrl,
    isDraftForSignature,
  ]);

  if (!trip) {
    return (
      <div className="p-8 text-center bg-white rounded-2xl border border-slate-200">
        <p className="text-slate-500 text-sm">Không tìm thấy Giấy phép rời cảng</p>
        <button
          onClick={() => onNavigate('trips')}
          className="mt-4 px-4 py-2 bg-blue-600 text-white rounded-xl text-xs font-bold cursor-pointer"
        >
          Quay lại danh sách
        </button>
      </div>
    );
  }

  const vessels = repository.getVessels();
  const crewCatalog = repository.getCrew();
  const accessibleVesselIds = getUserAccessibleVesselIds(currentUser, vessels, crewCatalog);

  if (currentUser.role === 'CAPTAIN') {
    const isAccessible = isTripAccessibleToUser(currentUser, trip, accessibleVesselIds);
    if (!isAccessible) {
      return (
        <div className="p-8 text-center bg-white rounded-2xl border border-rose-200 shadow-sm max-w-xl mx-auto my-12 animate-in fade-in">
          <div className="w-12 h-12 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center mx-auto mb-4">
            <AlertTriangle className="w-6 h-6" />
          </div>
          <h2 className="text-base font-bold text-slate-900">Không có quyền xem Giấy phép này</h2>
          <p className="text-slate-600 text-xs mt-2 leading-relaxed">
            Chủ tàu / Thuyền trưởng chỉ xem được Giấy phép của tàu mình. Hồ sơ này thuộc phương tiện {trip.vesselName} ({trip.vesselRegNumber}).
          </p>
          <button
            onClick={() => onNavigate('trips')}
            className="mt-5 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold transition shadow-xs cursor-pointer"
          >
            Quay lại danh sách hồ sơ của tàu bạn
          </button>
        </div>
      );
    }
  }

  const signedPdfName =
    resolvedFile?.fileName ||
    trip.issuedPdfName ||
    trip.officeSubmissionRecord?.issuedPdfName ||
    `GiayPhep_${trip.tripNumber}.pdf`;
  const isImageFile = Boolean(
    resolvedFile &&
      (resolvedFile.mimeType.startsWith('image/') ||
        /\.(png|jpe?g|webp|gif)$/i.test(resolvedFile.fileName))
  );

  const handleDownloadPdf = async () => {
    setIsDownloading(true);
    setDownloadError(null);
    try {
      const ok = resolvedFile
        ? await downloadResolvedPermitPdf(resolvedFile, trip)
        : await downloadResolvedPermitFile(trip);
      if (!ok) {
        setDownloadError('Không thể tải file PDF giấy phép. Vui lòng thử lại.');
      }
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="print:hidden space-y-4">
        <CoastalPageHero
          title={
            isDraftForSignature
              ? `Dự thảo Giấy phép (Chưa đóng dấu): ${trip.tripNumber}`
              : `Giấy phép rời cảng số: ${trip.orderNumber || trip.tripNumber}`
          }
          subtitle={`Tàu ${trip.vesselName} (${trip.vesselRegNumber}) • Tuyến: ${trip.routeName}`}
          icon={<FileCheck className="w-7 h-7" />}
          badge={
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => onNavigate('trip-detail', trip.id)}
                className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-white/15 hover:bg-white/25 text-white border border-white/25 text-[11px] font-bold transition cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Chi tiết hồ sơ</span>
              </button>
              {!isDraftForSignature && (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-black bg-white/15 text-amber-200 border border-amber-300/40">
                  <Lock className="w-3 h-3" />
                  Đã khóa cố định sau phát hành
                </span>
              )}
            </div>
          }
          rightContent={
            !isDraftForSignature && resolvedFile ? (
              <button
                type="button"
                disabled={isDownloading}
                onClick={handleDownloadPdf}
                className="px-4 py-2 text-xs font-extrabold text-[#072b61] bg-[#f4cf47] hover:bg-[#eab308] disabled:opacity-60 rounded-full transition cursor-pointer shadow-sm inline-flex items-center gap-1.5"
              >
                {isDownloading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4" />
                )}
                <span>Tải file PDF</span>
              </button>
            ) : undefined
          }
        />

        {downloadError && (
          <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs font-semibold text-rose-700">
            {downloadError}
          </div>
        )}
      </div>

      {!isDraftForSignature && isLoadingFile ? (
        <div className="print:hidden bg-white rounded-2xl border border-slate-200 shadow-sm py-16 flex flex-col items-center justify-center gap-3 text-slate-600 text-sm">
          <Loader2 className="w-7 h-7 animate-spin text-emerald-600" />
          <span className="font-semibold">Đang tải Giấy phép đã phát hành...</span>
        </div>
      ) : !isDraftForSignature && resolvedFile ? (
        <div className="print:hidden bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="px-4 py-3 bg-emerald-50 border-b border-emerald-200 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-bold text-emerald-950 truncate">
              Tệp giấy phép phát hành: <strong className="font-mono">{signedPdfName}</strong>
            </span>
            <button
              type="button"
              disabled={isDownloading}
              onClick={handleDownloadPdf}
              className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-xl font-black inline-flex items-center gap-1.5 cursor-pointer shadow-xs"
            >
              {isDownloading ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
              <span>Tải file PDF</span>
            </button>
          </div>
          {isImageFile ? (
            <div className="bg-slate-100 p-4 flex justify-center">
              <img
                src={resolvedFile.blobUrl}
                alt={resolvedFile.fileName}
                className="max-w-full max-h-[82vh] object-contain rounded-lg shadow-sm bg-white"
              />
            </div>
          ) : (
            <PdfCanvasViewer
              blob={resolvedFile.blob}
              src={resolvedFile.blobUrl}
              fileName={signedPdfName}
              onDownload={() => void handleDownloadPdf()}
              className="border-0 rounded-none"
              containerHeightClass="max-h-[76vh] min-h-[520px]"
            />
          )}
        </div>
      ) : (
        <DigitalOrderA4
          trip={trip}
          showActions={true}
          pdfOnlyActions={!isDraftForSignature}
          isDraftForSignature={isDraftForSignature}
          omitIslandInfo={
            isDraftForSignature ||
            currentUser.role === 'OFFICER' ||
            currentUser.role === 'DEPT_HEAD'
          }
        />
      )}
    </div>
  );
};

