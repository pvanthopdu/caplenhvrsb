/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { AlertCircle, Download, Loader2, ZoomIn, ZoomOut, RotateCcw, FileText } from 'lucide-react';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfCanvasViewerProps {
  blob?: Blob | null;
  src?: string | null;
  fileName?: string;
  onDownload?: () => void;
  className?: string;
  containerHeightClass?: string;
}

function decodeDataUrlToUint8Array(dataUrl: string): Uint8Array | null {
  try {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx < 0) return null;
    const header = dataUrl.slice(0, commaIdx);
    const body = dataUrl.slice(commaIdx + 1);
    if (/;base64$/i.test(header)) {
      const binary = atob(body.replace(/\s+/g, ''));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    }
    const decoded = decodeURIComponent(body);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i += 1) {
      bytes[i] = decoded.charCodeAt(i) & 0xff;
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Trình xem PDF trực tiếp bằng Canvas (PDF.js).
 * Khắc phục hoàn toàn lỗi trình duyệt chặn plugin PDF trong iframe lồng nhau hoặc trên thiết bị di động.
 */
export const PdfCanvasViewer: React.FC<PdfCanvasViewerProps> = ({
  blob,
  src,
  fileName,
  onDownload,
  className = '',
  containerHeightClass = 'max-h-[74vh] min-h-[360px]',
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const pagesHostRef = useRef<HTMLDivElement>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [rendering, setRendering] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const [containerWidth, setContainerWidth] = useState<number>(760);

  // Theo dõi chiều rộng khung chứa để render PDF vừa khít trên cả mobile & desktop
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateWidth = () => {
      const w = el.clientWidth;
      if (w > 120) {
        setContainerWidth(Math.max(260, w - 32));
      }
    };
    updateWidth();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateWidth);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, []);

  // Nạp dữ liệu PDF thành PDFDocumentProxy
  useEffect(() => {
    let cancelled = false;
    let activeTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    let loadedDoc: pdfjsLib.PDFDocumentProxy | null = null;

    const loadPdf = async () => {
      setLoading(true);
      setErrorMsg(null);
      setPdfDoc(null);
      setNumPages(0);

      try {
        let bytes: Uint8Array | null = null;

        if (blob) {
          const buf = await blob.arrayBuffer();
          bytes = new Uint8Array(buf);
        } else if (src) {
          if (src.startsWith('data:')) {
            bytes = decodeDataUrlToUint8Array(src);
          } else {
            const res = await fetch(src);
            if (!res.ok) {
              throw new Error(`Không thể tải tệp PDF (mã ${res.status}).`);
            }
            const buf = await res.arrayBuffer();
            bytes = new Uint8Array(buf);
          }
        }

        if (!bytes || bytes.byteLength === 0) {
          throw new Error('Tệp PDF trống hoặc không có dữ liệu hợp lệ.');
        }

        activeTask = pdfjsLib.getDocument({
          data: bytes,
          useSystemFonts: true,
        });
        const doc = await activeTask.promise;
        if (cancelled) {
          void doc.cleanup();
          return;
        }
        loadedDoc = doc;
        setPdfDoc(doc);
        setNumPages(doc.numPages);
      } catch (err: any) {
        if (!cancelled) {
          setErrorMsg(err?.message || 'Không thể đọc nội dung tệp PDF đã tải lên.');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void loadPdf();

    return () => {
      cancelled = true;
      if (loadedDoc) {
        void loadedDoc.cleanup().catch(() => {});
      }
      if (activeTask) {
        void activeTask.destroy().catch(() => {});
      }
    };
  }, [blob, src]);

  // Render tất cả các trang PDF ra các phần tử <canvas> sắc nét
  useEffect(() => {
    const host = pagesHostRef.current;
    if (!pdfDoc || !host) return;

    let cancelled = false;
    const renderTasks: pdfjsLib.RenderTask[] = [];

    const renderAllPages = async () => {
      setRendering(true);
      host.innerHTML = '';

      try {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const maxDisplayWidth = Math.min(containerWidth, 920);

        for (let pageNumber = 1; pageNumber <= pdfDoc.numPages; pageNumber += 1) {
          if (cancelled) return;
          const page = await pdfDoc.getPage(pageNumber);
          if (cancelled) return;

          const baseViewport = page.getViewport({ scale: 1 });
          const fitScale = maxDisplayWidth / Math.max(1, baseViewport.width);
          const cssScale = Math.max(0.5, fitScale * zoom);
          const displayViewport = page.getViewport({ scale: cssScale });
          const renderViewport = page.getViewport({ scale: cssScale * dpr });

          const pageWrap = document.createElement('div');
          pageWrap.className =
            'bg-white shadow-md border border-slate-200 rounded-lg overflow-hidden mx-auto';
          pageWrap.style.width = `${Math.floor(displayViewport.width)}px`;

          const canvas = document.createElement('canvas');
          canvas.width = Math.floor(renderViewport.width);
          canvas.height = Math.floor(renderViewport.height);
          canvas.style.width = `${Math.floor(displayViewport.width)}px`;
          canvas.style.height = `${Math.floor(displayViewport.height)}px`;
          canvas.className = 'block';

          pageWrap.appendChild(canvas);
          host.appendChild(pageWrap);

          const ctx = canvas.getContext('2d');
          if (!ctx) continue;

          const renderTask = page.render({
            canvasContext: ctx,
            viewport: renderViewport,
            canvas,
          });
          renderTasks.push(renderTask);
          await renderTask.promise;
        }
      } catch (err: any) {
        if (!cancelled && err?.name !== 'RenderingCancelledException') {
          setErrorMsg(err?.message || 'Lỗi khi hiển thị trang PDF.');
        }
      } finally {
        if (!cancelled) {
          setRendering(false);
        }
      }
    };

    void renderAllPages();

    return () => {
      cancelled = true;
      renderTasks.forEach((task) => {
        try {
          task.cancel();
        } catch {
          // ignore
        }
      });
    };
  }, [pdfDoc, zoom, containerWidth]);

  if (loading) {
    return (
      <div
        className={`flex flex-col items-center justify-center gap-3 py-14 bg-white rounded-xl border border-slate-200 text-slate-600 text-xs ${className}`}
      >
        <Loader2 className="w-7 h-7 animate-spin text-blue-600" />
        <p className="font-semibold">Đang đọc và hiển thị tệp PDF...</p>
      </div>
    );
  }

  if (errorMsg) {
    return (
      <div
        className={`flex flex-col items-center justify-center gap-3 p-8 bg-rose-50/70 rounded-xl border border-rose-200 text-center text-xs ${className}`}
      >
        <AlertCircle className="w-10 h-10 text-rose-600" />
        <div className="space-y-1 max-w-md">
          <p className="font-extrabold text-rose-900 text-sm">
            Không thể hiển thị trực tiếp tệp PDF
          </p>
          <p className="text-rose-800/90">{errorMsg}</p>
          {fileName && (
            <p className="text-[11px] font-mono text-slate-600 break-all">{fileName}</p>
          )}
        </div>
        {onDownload && (
          <button
            type="button"
            onClick={onDownload}
            className="mt-1 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold inline-flex items-center gap-1.5 cursor-pointer shadow-xs"
          >
            <Download className="w-4 h-4" />
            <span>Tải file PDF về máy</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`bg-slate-200/80 rounded-xl border border-slate-300 overflow-hidden flex flex-col ${className}`}
    >
      {/* Thanh điều khiển zoom & số trang */}
      <div className="px-3 py-2 bg-slate-100 border-b border-slate-300 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-700 shrink-0">
        <div className="flex items-center gap-1.5 font-bold min-w-0">
          <FileText className="w-3.5 h-3.5 text-blue-700 shrink-0" />
          <span className="tabular-nums">
            {numPages} trang PDF
          </span>
          {rendering && (
            <span className="inline-flex items-center gap-1 text-blue-700 font-semibold ml-1">
              <Loader2 className="w-3 h-3 animate-spin" />
              Đang kết xuất...
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.6, Math.round((z - 0.15) * 100) / 100))}
            className="p-1.5 rounded-lg bg-white hover:bg-slate-200 border border-slate-300 text-slate-700 cursor-pointer"
            title="Thu nhỏ"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="px-2 font-mono font-bold text-slate-800 min-w-[46px] text-center tabular-nums">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(2.2, Math.round((z + 0.15) * 100) / 100))}
            className="p-1.5 rounded-lg bg-white hover:bg-slate-200 border border-slate-300 text-slate-700 cursor-pointer"
            title="Phóng to"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setZoom(1)}
            className="p-1.5 rounded-lg bg-white hover:bg-slate-200 border border-slate-300 text-slate-700 cursor-pointer"
            title="Mặc định 100%"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Vùng cuộn hiển thị từng trang PDF */}
      <div className={`overflow-auto p-3 sm:p-4 ${containerHeightClass}`}>
        <div ref={pagesHostRef} className="space-y-3" />
      </div>
    </div>
  );
};
