/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckCircle2,
  Download,
  FileCheck,
  FileText,
  Loader2,
  Lock,
  X,
  XCircle,
} from 'lucide-react';
import { TripRecord } from '../../types';
import { repository } from '../../services/repository';
import { normalizeStatus } from '../../utils/userPermissions';
import { DigitalOrderA4 } from '../DigitalOrderA4';
import {
  downloadResolvedPermitFile,
  downloadResolvedPermitPdf,
  ResolvedIssuedPermitFile,
  resolveIssuedPermitFile,
} from '../../services/issuedPermitSyncService';
import { PdfCanvasViewer } from '../PdfCanvasViewer';

interface BpPermitViewerModalProps {
  isOpen: boolean;
  onClose: () => void;
  trip: TripRecord | null;
}

export const BpPermitViewerModal: React.FC<BpPermitViewerModalProps> = ({
  isOpen,
  onClose,
  trip,
}) => {
  const [resolvedFile, setResolvedFile] = useState<ResolvedIssuedPermitFile | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const st = trip ? normalizeStatus(trip.status) : '';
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
    if (!isOpen || !trip) {
      setResolvedFile(null);
      setLoadingFile(false);
      return;
    }

    let cancelled = false;
    let activeCleanup: (() => void) | null = null;

    if (!isDraftForSignature) {
      setLoadingFile(true);
      void resolveIssuedPermitFile(trip)
        .then((res) => {
          if (cancelled) {
            res?.cleanup();
            return;
          }
          if (res) {
            activeCleanup = res.cleanup;
            setResolvedFile(res);
          } else {
            setResolvedFile(null);
          }
        })
        .finally(() => {
          if (!cancelled) setLoadingFile(false);
        });
    } else {
      setResolvedFile(null);
      setLoadingFile(false);
    }

    return () => {
      cancelled = true;
      if (activeCleanup) activeCleanup();
    };
  }, [isOpen, trip?.id, trip?.issuedPdfUrl, trip?.issuedPdfName, isDraftForSignature]);

  if (!isOpen || !trip) return null;

  const signedPdfName =
    resolvedFile?.fileName ||
    trip.issuedPdfName ||
    trip.officeSubmissionRecord?.issuedPdfName ||
    `GiayPhep_${trip.tripNumber}.pdf`;
  const verifyResult = repository.verifyPermitByCode(
    trip.orderNumber || trip.verificationCode || trip.tripNumber
  );

  const handleDownloadPdf = async () => {
    setDownloading(true);
    try {
      if (resolvedFile) {
        await downloadResolvedPermitPdf(resolvedFile, trip);
        return;
      }
      await downloadResolvedPermitFile(trip);
    } finally {
      setDownloading(false);
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Xem Giấy phép rời cảng"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[110] flex items-end sm:items-center justify-center bg-slate-950/80 p-0 sm:p-4 backdrop-blur-xs"
    >
      <div className="w-full sm:max-w-5xl rounded-t-2xl sm:rounded-2xl bg-slate-100 shadow-2xl border border-slate-300 max-h-[95vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3 bg-[#07244d] text-white shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-white/10 border border-white/20 flex items-center justify-center shrink-0">
              <FileCheck className="w-5 h-5 text-sky-300" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-sm sm:text-base font-extrabold truncate">
                  {isDraftForSignature
                    ? `Dự thảo Giấy phép: ${trip.tripNumber}`
                    : `Giấy phép rời cảng số: ${trip.orderNumber || trip.tripNumber}`}
                </h3>
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-bold border ${
                    verifyResult.outcome === 'HOP_LE'
                      ? 'bg-emerald-500/20 text-emerald-200 border-emerald-400/40'
                      : verifyResult.outcome === 'DA_XUAT_BEN'
                      ? 'bg-sky-500/20 text-sky-200 border-sky-400/40'
                      : 'bg-rose-500/20 text-rose-200 border-rose-400/40'
                  }`}
                >
                  {verifyResult.outcome === 'HOP_LE' ? (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5" />
                  )}
                  <span>{verifyResult.label}</span>
                </span>
                {!isDraftForSignature && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-white/10 text-sky-100 border border-white/20">
                    <Lock className="w-3 h-3" />
                    <span>Cố định sau phát hành</span>
                  </span>
                )}
              </div>
              <p className="text-xs text-sky-200 truncate">
                {trip.vesselName} ({trip.vesselRegNumber}) · {trip.departurePortName} →{' '}
                {trip.arrivalPortName}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[42px] min-w-[42px] flex items-center justify-center rounded-xl hover:bg-white/10 cursor-pointer shrink-0"
            aria-label="Đóng xem giấy phép"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Signed PDF Toolbar: chỉ cho tải file PDF */}
        {!isDraftForSignature && resolvedFile && (
          <div className="px-4 sm:px-5 py-2.5 bg-emerald-50 border-b border-emerald-200 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
            <div className="flex items-center gap-2 text-emerald-950 min-w-0">
              <FileText className="w-4 h-4 text-emerald-700 shrink-0" />
              <span className="truncate">
                Giấy phép đã phát hành:{' '}
                <strong className="font-mono">{signedPdfName}</strong>
              </span>
            </div>
            <button
              type="button"
              disabled={downloading}
              onClick={() => void handleDownloadPdf()}
              className="px-3.5 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white font-bold inline-flex items-center gap-1.5 cursor-pointer shrink-0 shadow-xs"
            >
              {downloading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
              <span>Tải file PDF</span>
            </button>
          </div>
        )}

        {/* Scrollable Permit Body */}
        <div className="p-3 sm:p-5 overflow-y-auto flex-1">
          {!isDraftForSignature && loadingFile ? (
            <div className="bg-white rounded-xl border border-slate-200 p-10 flex flex-col items-center justify-center gap-3 text-slate-600 text-xs">
              <Loader2 className="w-7 h-7 animate-spin text-sky-600" />
              <p className="font-semibold">Đang tải Giấy phép đã phát hành...</p>
            </div>
          ) : !isDraftForSignature && resolvedFile ? (
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden shadow-sm">
              {resolvedFile.isImage ? (
                <img
                  src={resolvedFile.blobUrl}
                  alt={signedPdfName}
                  className="w-full h-auto max-h-[76vh] object-contain mx-auto"
                />
              ) : (
                <PdfCanvasViewer
                  blob={resolvedFile.blob}
                  src={resolvedFile.blobUrl}
                  fileName={signedPdfName}
                  onDownload={() => void handleDownloadPdf()}
                  className="border-0 rounded-none"
                  containerHeightClass="max-h-[72vh] min-h-[420px]"
                />
              )}
            </div>
          ) : (
            <DigitalOrderA4
              trip={trip}
              showActions={true}
              pdfOnlyActions={!isDraftForSignature}
              isDraftForSignature={isDraftForSignature}
            />
          )}
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-5 py-2.5 border-t border-slate-200 bg-white flex justify-end shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] px-5 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-bold cursor-pointer"
          >
            Đóng giấy phép
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
};
