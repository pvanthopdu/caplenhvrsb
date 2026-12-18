import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import html2canvas from 'html2canvas';
import {
  AlignmentType,
  BorderStyle,
  Document as DocxDocument,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  UnderlineType,
  VerticalAlign,
  WidthType,
  convertMillimetersToTwip,
} from 'docx';
import { TripRecord, Vessel } from '../types';
import { repository } from '../services/repository';
import { getStatusInfo, formatDate, formatTime } from './formatters';

/**
 * Chuẩn hóa tên bến rời cảng trên Giấy phép rời cảng: chuyển "Bến" / "Bến cảng" thành "Cảng".
 */
export function formatDeparturePortAsCang(portName?: string): string {
  const raw = (portName || '').trim();
  if (!raw) return '';
  return raw
    .replace(/(^|\s)bến\s+cảng(?=\s|$)/giu, '$1Cảng')
    .replace(/(^|\s)bến(?=\s|$)/giu, '$1Cảng');
}

/**
 * Loại bỏ thông tin "Đảo Lớn", "Đảo Bé" khỏi tên cảng/bến khi xuất dự thảo, Word, PDF
 * cho nhóm Chuyên viên Phòng An toàn giao thông.
 */
export function stripIslandInfoFromPermitPort(
  portName?: string,
  options?: { asCang?: boolean }
): string {
  const raw = (portName || '').trim();
  if (!raw) return '';

  const hadDaoLon = /đảo\s+lớn/iu.test(raw);
  const hadDaoBe = /đảo\s+bé/iu.test(raw);

  let cleaned = raw
    // VD: "Bến Đảo Bé (An Bình)" -> "Bến An Bình"; "Đảo Lớn (Bến Lý Sơn)" -> "Bến Lý Sơn"
    .replace(/đảo\s+(?:lớn|bé)\s*\(([^)]+)\)/giu, '$1')
    // VD: "Bến cảng Lý Sơn (Đảo Lớn)" -> "Bến cảng Lý Sơn"; "Bến An Bình (Đảo Bé)" -> "Bến An Bình"
    .replace(/\(\s*(?:[^()]*?)đảo\s+(?:lớn|bé)(?:[^()]*?)\s*\)/giu, '')
    // VD: "Bến cảng Lý Sơn – Đảo Lớn" / "Bến An Bình, Đảo Bé" -> "Bến cảng Lý Sơn" / "Bến An Bình"
    .replace(/\s*[-–—,]\s*đảo\s+(?:lớn|bé)(?=$|[\s,.)–—-])/giu, '')
    .replace(/(^|[\s,(])đảo\s+(?:lớn|bé)\s*[-–—,]\s*/giu, '$1')
    // Trường hợp còn lại "Đảo Lớn" / "Đảo Bé" đứng trực tiếp trong chuỗi
    .replace(/(^|[\s,(])đảo\s+(?:lớn|bé)(?=$|[\s,.)–—-])/giu, '$1')
    // Dọn dấu ngoặc rỗng & khoảng trắng/dấu câu thừa
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,–—-]+|[\s,–—-]+$/g, '')
    .trim();

  // Nếu sau khi bỏ "Đảo Lớn"/"Đảo Bé" chỉ còn tiền tố "Bến"/"Cảng"/"Cầu cập" hoặc rỗng thì bù địa danh chuẩn
  if (!cleaned || /^(?:bến\s+cảng|bến|cảng|cầu\s+cập)$/iu.test(cleaned)) {
    const prefix = cleaned ? `${cleaned} ` : '';
    if (hadDaoBe) {
      cleaned = `${prefix}An Bình`.trim();
    } else if (hadDaoLon) {
      cleaned = `${prefix}Lý Sơn`.trim();
    }
  }

  return options?.asCang ? formatDeparturePortAsCang(cleaned) : cleaned;
}

const LEGACY_AN_BINH_PORT_REGEX =
  /^bến\s+(?:đảo\s+bé\s*\(\s*an\s+bình\s*\)|an\s+bình(?:\s*\(\s*đảo\s+bé\s*\))?|cập\s+tàu\s+an\s+bình(?:\s*\(\s*đảo\s+bé\s*\))?)$/iu;

/**
 * Lấy tên Cảng rời (Thời gian rời cảng) ưu tiên theo danh mục bến cảng hiện hành của hệ thống.
 */
export function resolvePermitDeparturePort(
  trip: Pick<TripRecord, 'departurePortId' | 'departurePortName'>,
  options?: { omitIslandInfo?: boolean }
): string {
  const systemPort = trip.departurePortId
    ? repository.getPortById(trip.departurePortId)
    : undefined;
  const rawName = (systemPort?.name || trip.departurePortName || '').trim();
  if (!rawName) return '';
  const shouldOmitIslandInfo = options?.omitIslandInfo ?? true;
  return shouldOmitIslandInfo
    ? stripIslandInfoFromPermitPort(rawName, { asCang: true })
    : formatDeparturePortAsCang(rawName);
}

/**
 * Lấy tên Cảng đến theo đúng thông tin bến cảng của hệ thống.
 * - Đối với nhóm Chuyên viên Phòng An toàn giao thông: ưu tiên tên cảng đang cấu hình trong hệ thống
 *   (giữ nguyên nguyên văn tên cảng hệ thống, không cắt mất chữ "Đảo Bé"), đồng thời chuẩn hóa
 *   tên cũ "Bến An Bình" / "Bến Đảo Bé (An Bình)" thành "Cầu cập Đảo Bé".
 */
export function resolvePermitArrivalPort(
  trip: Pick<TripRecord, 'arrivalPortId' | 'arrivalPortName'>,
  options?: { omitIslandInfo?: boolean }
): string {
  const systemPort = trip.arrivalPortId
    ? repository.getPortById(trip.arrivalPortId)
    : undefined;
  const rawName = (systemPort?.name || trip.arrivalPortName || '').trim();
  if (!rawName) return '';

  const shouldUseOfficerRule = options?.omitIslandInfo ?? true;
  if (shouldUseOfficerRule && LEGACY_AN_BINH_PORT_REGEX.test(rawName)) {
    return 'Cầu cập Đảo Bé';
  }
  return rawName;
}

/**
 * Chuẩn hóa tên tuyến hành trình không chứa thông tin "Đảo Lớn", "Đảo Bé".
 */
export function formatPermitRouteWithoutIsland(
  routeName?: string,
  departurePortName?: string,
  arrivalPortName?: string
): string {
  const cleanDep = stripIslandInfoFromPermitPort(departurePortName, { asCang: true });
  const cleanArr = stripIslandInfoFromPermitPort(arrivalPortName, { asCang: false });
  const rawRoute = (routeName || '').trim();
  if (rawRoute && !/đảo\s+(?:lớn|bé)/iu.test(rawRoute)) {
    return rawRoute;
  }
  if (cleanDep && cleanArr) {
    return `${cleanDep} → ${cleanArr}`;
  }
  return cleanDep || cleanArr || 'Tuyến vận tải thủy nội địa VR-SB';
}

/**
 * Xuất danh sách chuyến đi ra tệp Excel (.xlsx) bằng thư viện SheetJS
 */
export function exportTripsToExcel(trips: TripRecord[], fileName = 'Danh_sach_cap_lenh_VRSB.xlsx'): void {
  const defaultSignerName = repository.getPermitSignerConfig().name;
  const exportData = trips.map((t, idx) => ({
    STT: idx + 1,
    'Mã hồ sơ': t.tripNumber,
    'Số hiệu lệnh': t.orderNumber || 'Chưa cấp',
    'Tên phương tiện': t.vesselName,
    'Số đăng ký': t.vesselRegNumber,
    'Tuyến hành trình': t.routeName,
    'Bến rời': t.departurePortName,
    'Bến đến': t.arrivalPortName,
    'Ngày lập': formatDate(t.createdDate),
    'Giờ dự kiến rời': formatTime(t.scheduledDepartureTime),
    'Giờ rời thực tế': formatTime(t.actualDepartureTime),
    'Số hành khách': t.passengerCount,
    'Hàng hóa (tấn)': t.cargoTons,
    'Thuyền trưởng': t.captainName,
    'Trạng thái': getStatusInfo(t.status).label,
    'Người duyệt lệnh':
      t.approvedByName === 'Phạm Minh Đức' || t.approvedByName === 'Lãnh đạo Sở Xây dựng'
        ? defaultSignerName
        : t.approvedByName || (t.orderNumber ? defaultSignerName : ''),
    'Quá hạn xử lý': t.isOverallOverdue ? 'CÓ (Quá hạn)' : 'Không',
  }));

  const worksheet = XLSX.utils.json_to_sheet(exportData);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Lệnh Vào Rời Bến');
  XLSX.writeFile(workbook, fileName);
}

/**
 * Xuất danh sách hành khách ra Excel để kiểm soát
 */
export function exportPassengersToExcel(trip: TripRecord): void {
  const dc = trip.bpDepartureControl;
  const exportData = dc
    ? [
        ...dc.checklist.map((item, idx) => ({
          STT: idx + 1,
          'Phân loại': item.personType === 'CREW' ? 'Thuyền viên' : 'Hành khách',
          'Họ và tên': item.fullName,
          'Năm sinh / Chức danh': item.positionTitle || item.birthYear || '',
          'Số CCCD / Chứng chỉ': item.idNumber || '',
          'Trạng thái thực tế':
            (item.isOnboard ?? item.boarded) ? 'Có mặt trên tàu (đã kiểm soát BP)' : 'Vắng mặt / Không lên tàu',
          'Quét QR CCCD': item.scanMethod === 'QR_CCCD' ? 'Đã quét' : 'Rà thủ công',
        })),
        ...(dc.unlistedPeople || []).map((u, idx) => ({
          STT: dc.checklist.length + idx + 1,
          'Phân loại': 'NGOÀI DANH SÁCH (R12)',
          'Họ và tên': u.fullName,
          'Năm sinh / Chức danh': u.birthYear || '',
          'Số CCCD / Chứng chỉ': u.idNumber || '',
          'Trạng thái thực tế': u.note || 'Phát hiện thêm tại bến',
          'Quét QR CCCD': 'Bổ sung',
        })),
      ]
    : trip.passengers.map((p, idx) => ({
        STT: idx + 1,
        'Phân loại': 'Hành khách',
        'Họ và tên': p.fullName,
        'Năm sinh': p.birthDate || (p.birthYear > 0 ? p.birthYear : ''),
        'Địa chỉ': p.address,
        'Quốc Tịch': p.nationality || 'Việt Nam',
        'CCCD/Hộ chiếu': p.idNumber,
        'Số điện thoại': p.phone,
        'Đã lên tàu': p.isBoarded ? 'Đã lên tàu' : 'Chưa',
      }));

  const worksheet = XLSX.utils.json_to_sheet(exportData);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Danh sách người trên tàu');
  XLSX.writeFile(workbook, `Danh_sach_tren_tau_${trip.vesselName}_${trip.tripNumber}.xlsx`);
}

/**
 * Hỗ trợ in ấn mẫu lệnh A4 trực tiếp qua trình duyệt với thiết lập chuẩn
 */
export function triggerPrintOrder(): void {
  window.print();
}

const DOCX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const DOCX_FONT = 'Times New Roman';

const NO_BORDERS = {
  top: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  bottom: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  insideHorizontal: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  insideVertical: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
} as const;

const NO_CELL_BORDERS = {
  top: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  bottom: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
} as const;

function docRun(
  text: string,
  opts?: {
    size?: number;
    bold?: boolean;
    italics?: boolean;
    underline?: boolean;
    superScript?: boolean;
  }
): TextRun {
  return new TextRun({
    text,
    font: DOCX_FONT,
    color: '000000',
    size: opts?.size ?? 24, // 12pt
    bold: opts?.bold,
    italics: opts?.italics,
    underline: opts?.underline ? { type: UnderlineType.SINGLE } : undefined,
    superScript: opts?.superScript,
  });
}

function fieldCell(
  widthDxa: number,
  columnSpan: number,
  viRuns: TextRun[],
  enRuns: TextRun[]
): TableCell {
  return new TableCell({
    width: { size: widthDxa, type: WidthType.DXA },
    columnSpan,
    borders: NO_CELL_BORDERS,
    verticalAlign: VerticalAlign.TOP,
    margins: { top: 30, bottom: 30, left: 0, right: 40 },
    children: [
      new Paragraph({
        spacing: { before: 0, after: 15, line: 290 },
        children: viRuns,
      }),
      new Paragraph({
        spacing: { before: 0, after: 35, line: 276 },
        children: enRuns,
      }),
    ],
  });
}

/**
 * Xuất tệp văn bản Microsoft Word (.docx) chuẩn OOXML theo mẫu GIẤY PHÉP RỜI CẢNG / PORT CLEARANCE
 * Dùng cho dự thảo trình ký trên Office (để trống phần ký tay và không có dấu đỏ)
 */
export async function buildOrderWordDocument(
  trip: TripRecord,
  vessel?: Vessel,
  overrideOrderNumber?: string,
  options?: { omitIslandInfo?: boolean }
): Promise<{ fileName: string; blob: Blob }> {
  const now = new Date();
  const signRefDate = trip.issuedAt ? new Date(trip.issuedAt) : trip.approvedAt ? new Date(trip.approvedAt) : now;
  const signDay = String(signRefDate.getDate()).padStart(2, '0');
  const signMonth = String(signRefDate.getMonth() + 1).padStart(2, '0');
  const signYear = signRefDate.getFullYear();

  const depDate = trip.scheduledDepartureTime ? new Date(trip.scheduledDepartureTime) : now;
  const depHour = String(depDate.getHours()).padStart(2, '0');
  const depMinute = String(depDate.getMinutes()).padStart(2, '0');
  const depDay = String(depDate.getDate()).padStart(2, '0');
  const depMonth = String(depDate.getMonth() + 1).padStart(2, '0');
  const depYear = depDate.getFullYear();

  const validDate = trip.orderValidUntil
    ? new Date(trip.orderValidUntil)
    : new Date(depDate.getTime() + 24 * 3600 * 1000);
  const valHour = String(validDate.getHours()).padStart(2, '0');
  const valMinute = String(validDate.getMinutes()).padStart(2, '0');
  const valDay = String(validDate.getDate()).padStart(2, '0');
  const valMonth = String(validDate.getMonth() + 1).padStart(2, '0');
  const valYear = validDate.getFullYear();

  const permitNo =
    (overrideOrderNumber || trip.orderNumber || '').trim() ||
    repository.getSuggestedNextPermitNumber(trip.departurePortId);

  const crewCountStr = String(trip.crewMembers?.length ?? 0).padStart(2, '0');
  const passengerCountVal = trip.passengerCount ?? trip.passengers?.length ?? 0;
  const cargoVal = Number(trip.cargoTons || 0);
  const cargoStr =
    cargoVal === 0
      ? '00 tấn'
      : `${Number.isInteger(cargoVal) ? String(cargoVal).padStart(2, '0') : cargoVal} tấn`;
  const transitCargoValue =
    trip.hasTransitCargo && trip.cargoDescription ? trip.cargoDescription.trim() : '';
  const shouldOmitIslandInfo = options?.omitIslandInfo ?? true;
  const departurePortAsCang = resolvePermitDeparturePort(trip, {
    omitIslandInfo: shouldOmitIslandInfo,
  });
  const arrivalPortDisplay = resolvePermitArrivalPort(trip, {
    omitIslandInfo: shouldOmitIslandInfo,
  });
  const grossTonnageStr = trip.grossTonnage
    ? `${trip.grossTonnage}`
    : vessel?.grossTonnage
    ? `${vessel.grossTonnage}`
    : '';
  const signerCfg = repository.getPermitSignerConfig();
  const signerName =
    !trip.approvedByName ||
    trip.approvedByName === 'Phạm Minh Đức' ||
    trip.approvedByName === 'Lãnh đạo Sở Xây dựng'
      ? signerCfg.name
      : trip.approvedByName;

  // Khổ A4 (210x297mm), lề 14mm -> chiều rộng nội dung 182mm (~10318 twips), lề khung viền 18pt mỗi bên -> inner = 9598 twips
  const pageWidthTwip = convertMillimetersToTwip(210);
  const pageHeightTwip = convertMillimetersToTwip(297);
  const pageMarginTwip = convertMillimetersToTwip(14);
  const frameWidthTwip = pageWidthTwip - pageMarginTwip * 2; // ~10318
  const framePadHorizontal = 360; // 18pt
  const innerWidth = frameWidthTwip - framePadHorizontal * 2; // ~9598

  const headerLeftW = Math.round(innerWidth * 0.39);
  const headerRightW = innerWidth - headerLeftW;
  const orgRuleSideW = Math.round(headerLeftW * 0.435);
  const orgRuleMidW = headerLeftW - orgRuleSideW * 2;

  // Lưới 4 cột cho bảng chỉ tiêu (40% | 22% | 13% | 25%) -> hỗ trợ cả hàng 40/35/25 và 62/38
  const col1W = Math.round(innerWidth * 0.4);
  const col2W = Math.round(innerWidth * 0.22);
  const col3W = Math.round(innerWidth * 0.13);
  const col4W = innerWidth - col1W - col2W - col3W;

  const footerLeftW = Math.round(innerWidth * 0.44);
  const footerRightW = innerWidth - footerLeftW;

  // Bảng gạch ngang 1/3 dưới dòng "SỞ XÂY DỰNG"
  const orgUnderlineTable = new Table({
    width: { size: headerLeftW, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: [orgRuleSideW, orgRuleMidW, orgRuleSideW],
    borders: NO_BORDERS,
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: orgRuleSideW, type: WidthType.DXA },
            borders: NO_CELL_BORDERS,
            children: [new Paragraph({ spacing: { before: 0, after: 0, line: 40 }, children: [] })],
          }),
          new TableCell({
            width: { size: orgRuleMidW, type: WidthType.DXA },
            borders: {
              top: { style: BorderStyle.SINGLE, size: 8, color: '000000' },
              bottom: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
              left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
              right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
            },
            children: [new Paragraph({ spacing: { before: 0, after: 0, line: 40 }, children: [] })],
          }),
          new TableCell({
            width: { size: orgRuleSideW, type: WidthType.DXA },
            borders: NO_CELL_BORDERS,
            children: [new Paragraph({ spacing: { before: 0, after: 0, line: 40 }, children: [] })],
          }),
        ],
      }),
    ],
  });

  // 1. Bảng tiêu ngữ & cơ quan ban hành
  const headerTable = new Table({
    width: { size: innerWidth, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: [headerLeftW, headerRightW],
    borders: NO_BORDERS,
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: headerLeftW, type: WidthType.DXA },
            borders: NO_CELL_BORDERS,
            verticalAlign: VerticalAlign.TOP,
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 0, after: 20, line: 276 },
                children: [docRun('UBND TỈNH QUẢNG NGÃI', { size: 23 })],
              }),
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 0, after: 40, line: 276 },
                children: [docRun('SỞ XÂY DỰNG', { size: 24, bold: true })],
              }),
              orgUnderlineTable,
            ],
          }),
          new TableCell({
            width: { size: headerRightW, type: WidthType.DXA },
            borders: NO_CELL_BORDERS,
            verticalAlign: VerticalAlign.TOP,
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 0, after: 20, line: 276 },
                children: [docRun('CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM', { size: 23, bold: true })],
              }),
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 0, after: 20, line: 276 },
                children: [docRun('Độc lập - Tự do - Hạnh phúc', { size: 24, bold: true, underline: true })],
              }),
            ],
          }),
        ],
      }),
    ],
  });

  // 2. Bảng các chỉ tiêu song ngữ Việt - Anh
  const fieldTable = new Table({
    width: { size: innerWidth, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: [col1W, col2W, col3W, col4W],
    borders: NO_BORDERS,
    rows: [
      // Dòng 1: Tên tàu (40%) | Quốc tịch tàu (35%) | Hô hiệu (25%)
      new TableRow({
        children: [
          fieldCell(
            col1W,
            1,
            [docRun('Tên tàu: '), docRun((trip.vesselName || '').toUpperCase(), { bold: true })],
            [docRun('Name of ship', { size: 23 })]
          ),
          fieldCell(
            col2W + col3W,
            2,
            [docRun('Quốc tịch tàu: '), docRun('Việt Nam', { bold: true })],
            [docRun('Flag State of ship', { size: 23 })]
          ),
          fieldCell(
            col4W,
            1,
            [docRun('Hô hiệu')],
            [docRun('Call sign', { size: 23 })]
          ),
        ],
      }),
      // Dòng 2: Số đăng ký hành chính
      new TableRow({
        children: [
          fieldCell(
            innerWidth,
            4,
            [docRun('Số đăng ký hành chính: (*) '), docRun(trip.vesselRegNumber || '', { bold: true })],
            [docRun('Official number', { size: 23 })]
          ),
        ],
      }),
      // Dòng 3: Dung tích toàn phần (62%) | Tên thuyền trưởng (38%)
      new TableRow({
        children: [
          fieldCell(
            col1W + col2W,
            2,
            grossTonnageStr
              ? [docRun('Dung tích toàn phần: '), docRun(grossTonnageStr, { bold: true })]
              : [docRun('Dung tích toàn phần:')],
            [docRun('Gross tonnage', { size: 23 })]
          ),
          fieldCell(
            col3W + col4W,
            2,
            [docRun('Tên thuyền trưởng: '), docRun(trip.captainName || '', { bold: true })],
            [docRun('Name of master', { size: 23 })]
          ),
        ],
      }),
      // Dòng 4: Số lượng thuyền viên (62%) | Số lượng hành khách (38%)
      new TableRow({
        children: [
          fieldCell(
            col1W + col2W,
            2,
            [docRun('Số lượng thuyền viên: '), docRun(crewCountStr, { bold: true })],
            [docRun('Number of crews', { size: 23 })]
          ),
          fieldCell(
            col3W + col4W,
            2,
            [docRun('Số lượng hành khách: '), docRun(String(passengerCountVal), { bold: true })],
            [docRun('Number of passenger', { size: 23 })]
          ),
        ],
      }),
      // Dòng 5: Hàng hóa trên tàu
      new TableRow({
        children: [
          fieldCell(
            innerWidth,
            4,
            [docRun('Hàng hóa trên tàu: '), docRun(cargoStr, { bold: true })],
            [docRun('Cargo', { size: 23 })]
          ),
        ],
      }),
      // Dòng 6: Hàng hóa quá cảnh
      new TableRow({
        children: [
          fieldCell(
            innerWidth,
            4,
            transitCargoValue
              ? [docRun('Hàng hóa quá cảnh: '), docRun(transitCargoValue, { bold: true })]
              : [docRun('Hàng hóa quá cảnh:')],
            [docRun('Transit cargo', { size: 23 })]
          ),
        ],
      }),
      // Dòng 7: Thời gian rời cảng
      new TableRow({
        children: [
          fieldCell(
            innerWidth,
            4,
            [
              docRun('Thời gian rời cảng: '),
              docRun(
                `${departurePortAsCang}, lúc ${depHour} giờ ${depMinute}, ngày ${depDay} tháng ${depMonth} năm ${depYear}`,
                { bold: true }
              ),
            ],
            [docRun('Time of departure                    Date', { size: 23 })]
          ),
        ],
      }),
      // Dòng 8: Cảng đến
      new TableRow({
        children: [
          fieldCell(
            innerWidth,
            4,
            [docRun('Cảng đến: '), docRun(arrivalPortDisplay, { bold: true })],
            [docRun('Next port of call', { size: 23 })]
          ),
        ],
      }),
      // Dòng 9: Hiệu lực Giấy phép
      new TableRow({
        children: [
          fieldCell(
            innerWidth,
            4,
            [
              docRun('Giấy phép rời cảng này có hiệu lực đến '),
              docRun(
                `${valHour} giờ ${valMinute}, ngày ${valDay} tháng ${valMonth} năm ${valYear}`,
                { bold: true }
              ),
            ],
            [docRun('This port clearance is valid until', { size: 23 })]
          ),
        ],
      }),
      // Dòng 10: Giấy phép số
      new TableRow({
        children: [
          fieldCell(
            innerWidth,
            4,
            [docRun('Giấy phép số: '), docRun(permitNo, { bold: true })],
            [docRun('N', { size: 23 }), docRun('o', { size: 23, superScript: true })]
          ),
        ],
      }),
    ],
  });

  // 3. Bảng chân trang & phần ký (để trống 5 dòng cho ký tươi / ký số)
  const signerParagraphs: Paragraph[] = [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 0, after: 20, line: 288 },
      children: [
        docRun(`${signerCfg.location}, ngày ${signDay} tháng ${signMonth} năm ${signYear}`, {
          italics: true,
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 0, after: 40, line: 288 },
      children: [docRun('Date.....mm.....yy', { italics: true })],
    }),
  ];

  if (signerCfg.authority) {
    signerParagraphs.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 40, after: 20, line: 288 },
        children: [docRun(signerCfg.authority.toUpperCase(), { bold: true })],
      })
    );
  }

  signerParagraphs.push(
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: signerCfg.authority ? 0 : 40, after: 20, line: 288 },
      children: [docRun(signerCfg.title.toUpperCase(), { bold: true })],
    })
  );

  // Giữ đúng 5 dòng trống dành cho chữ ký và con dấu
  for (let i = 0; i < 5; i += 1) {
    signerParagraphs.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 0, after: 0, line: 300 },
        children: [docRun('')],
      })
    );
  }

  signerParagraphs.push(
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 0, after: 0, line: 288 },
      children: [docRun(signerName, { bold: true })],
    })
  );

  const footerTable = new Table({
    width: { size: innerWidth, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: [footerLeftW, footerRightW],
    borders: NO_BORDERS,
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: footerLeftW, type: WidthType.DXA },
            borders: NO_CELL_BORDERS,
            verticalAlign: VerticalAlign.TOP,
            margins: { top: 560, bottom: 0, left: 0, right: 120 },
            children: [
              new Paragraph({
                spacing: { before: 0, after: 30, line: 280 },
                children: [
                  docRun('(*) Mục này chỉ khai đối với phương tiện thủy nội địa.', { size: 22 }),
                ],
              }),
              new Paragraph({
                spacing: { before: 0, after: 0, line: 280 },
                children: [docRun('Only for inland waterway ships.', { size: 22 })],
              }),
            ],
          }),
          new TableCell({
            width: { size: footerRightW, type: WidthType.DXA },
            borders: NO_CELL_BORDERS,
            verticalAlign: VerticalAlign.TOP,
            children: signerParagraphs,
          }),
        ],
      }),
    ],
  });

  // Khung viền đen 2pt bao trọn trang Giấy phép rời cảng
  const outerFrameTable = new Table({
    width: { size: frameWidthTwip, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: [frameWidthTwip],
    borders: {
      top: { style: BorderStyle.SINGLE, size: 16, color: '000000' },
      bottom: { style: BorderStyle.SINGLE, size: 16, color: '000000' },
      left: { style: BorderStyle.SINGLE, size: 16, color: '000000' },
      right: { style: BorderStyle.SINGLE, size: 16, color: '000000' },
      insideHorizontal: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      insideVertical: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: frameWidthTwip, type: WidthType.DXA },
            margins: {
              top: 320,
              bottom: 400,
              left: framePadHorizontal,
              right: framePadHorizontal,
            },
            children: [
              headerTable,
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 420, after: 30, line: 288 },
                children: [docRun('GIẤY PHÉP RỜI CẢNG', { size: 27, bold: true })],
              }),
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 0, after: 260, line: 288 },
                children: [docRun('PORT CLEARANCE', { size: 26, bold: true })],
              }),
              fieldTable,
              new Paragraph({
                spacing: { before: 160, after: 0, line: 120 },
                children: [],
              }),
              footerTable,
            ],
          }),
        ],
      }),
    ],
  });

  const doc = new DocxDocument({
    title: `GIẤY PHÉP RỜI CẢNG - ${permitNo}`,
    creator: 'Sở Xây dựng tỉnh Quảng Ngãi',
    styles: {
      default: {
        document: {
          run: {
            font: DOCX_FONT,
            size: 24,
            color: '000000',
          },
        },
      },
    },
    sections: [
      {
        properties: {
          page: {
            size: {
              width: pageWidthTwip,
              height: pageHeightTwip,
            },
            margin: {
              top: pageMarginTwip,
              bottom: pageMarginTwip,
              left: pageMarginTwip,
              right: pageMarginTwip,
            },
          },
        },
        children: [outerFrameTable],
      },
    ],
  });

  const rawBlob = await Packer.toBlob(doc);
  const blob = new Blob([rawBlob], { type: DOCX_MIME_TYPE });
  return {
    fileName: `Giay_Phep_Roi_Cang_${permitNo.replace(/[\/\\\s]+/g, '_')}.docx`,
    blob,
  };
}

export async function downloadOrderWord(
  trip: TripRecord,
  vessel?: Vessel,
  overrideOrderNumber?: string,
  options?: { omitIslandInfo?: boolean }
): Promise<void> {
  const { fileName, blob } = await buildOrderWordDocument(
    trip,
    vessel,
    overrideOrderNumber,
    options
  );
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const UNSUPPORTED_COLOR_FN_RE = /(?:oklch|oklab|color-mix|\blch|\blab|\bcolor)\s*\(/i;

function convertColorExprToRgba(
  expr: string,
  ctx: CanvasRenderingContext2D,
  cache: Map<string, string>
): string {
  const key = expr.trim();
  const cached = cache.get(key);
  if (cached) return cached;

  try {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = 'rgba(0, 0, 0, 0)';
    ctx.fillStyle = key;
    ctx.fillRect(0, 0, 1, 1);
    const data = ctx.getImageData(0, 0, 1, 1).data;
    const r = data[0];
    const g = data[1];
    const b = data[2];
    const a = data[3];
    const converted =
      a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`;
    cache.set(key, converted);
    return converted;
  } catch {
    return 'rgb(0, 0, 0)';
  }
}

/**
 * Thay thế toàn bộ hàm màu CSS Color 4 (oklch, oklab, lch, lab, color-mix, color)
 * sang rgb()/rgba() để html2canvas phân tích an toàn với Tailwind CSS v4.
 */
function sanitizeUnsupportedColorFunctions(
  input: string,
  ctx: CanvasRenderingContext2D,
  cache: Map<string, string>
): string {
  if (!input || !UNSUPPORTED_COLOR_FN_RE.test(input)) return input;

  const fnNames = ['color-mix', 'oklch', 'oklab', 'lch', 'lab', 'color'];
  let out = '';
  let i = 0;

  while (i < input.length) {
    let matchedFn: string | null = null;
    const prevChar = i > 0 ? input[i - 1] : '';
    const isWordBoundary = !prevChar || !/[a-zA-Z0-9_-]/.test(prevChar);

    if (isWordBoundary) {
      const rest = input.slice(i).toLowerCase();
      for (const fn of fnNames) {
        if (rest.startsWith(`${fn}(`)) {
          matchedFn = fn;
          break;
        }
      }
    }

    if (!matchedFn) {
      out += input[i];
      i += 1;
      continue;
    }

    const startIdx = i;
    let depth = 0;
    let j = i + matchedFn.length;
    while (j < input.length) {
      if (input[j] === '(') depth += 1;
      else if (input[j] === ')') {
        depth -= 1;
        if (depth === 0) {
          j += 1;
          break;
        }
      }
      j += 1;
    }

    const expr = input.slice(startIdx, j);
    if (/\bvar\s*\(/i.test(expr)) {
      // Giữ nguyên khi còn var(...) trong stylesheet thô; sẽ được giải ở bước computedStyle
      out += expr;
    } else {
      out += convertColorExprToRgba(expr, ctx, cache);
    }
    i = j;
  }

  // Loại bỏ cú pháp nội suy không gian màu trong gradient (vd: "linear-gradient(to right in oklab, ...)")
  out = out.replace(
    /\s+in\s+(?:oklch|oklab|srgb|srgb-linear|lab|lch|hsl|hwb)(?:\s+(?:shorter|longer|increasing|decreasing)\s+hue)?/gi,
    ''
  );

  return out;
}

const COLOR_STYLE_PROPS: Array<{ css: string; camel: keyof CSSStyleDeclaration }> = [
  { css: 'color', camel: 'color' },
  { css: 'background-color', camel: 'backgroundColor' },
  { css: 'border-top-color', camel: 'borderTopColor' },
  { css: 'border-right-color', camel: 'borderRightColor' },
  { css: 'border-bottom-color', camel: 'borderBottomColor' },
  { css: 'border-left-color', camel: 'borderLeftColor' },
  { css: 'outline-color', camel: 'outlineColor' },
  { css: 'text-decoration-color', camel: 'textDecorationColor' },
  { css: 'box-shadow', camel: 'boxShadow' },
  { css: 'text-shadow', camel: 'textShadow' },
  { css: 'background-image', camel: 'backgroundImage' },
  { css: 'caret-color', camel: 'caretColor' },
  { css: 'fill', camel: 'fill' as keyof CSSStyleDeclaration },
  { css: 'stroke', camel: 'stroke' as keyof CSSStyleDeclaration },
];

function sanitizeClonedDocumentColors(clonedDoc: Document, rootElement: HTMLElement | null): void {
  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = 1;
  probeCanvas.height = 1;
  const ctx = probeCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;

  const cache = new Map<string, string>();
  const clonedWin = clonedDoc.defaultView || window;

  // 1. Thu thập và ghi đè toàn bộ biến màu CSS :root (Tailwind v4 --color-*) sang rgb()/rgba()
  const rootVarOverrides: string[] = [];
  const rootComputed = window.getComputedStyle(document.documentElement);
  const seenVars = new Set<string>();

  const collectCustomProps = (rules: CSSRuleList | undefined) => {
    if (!rules) return;
    for (let r = 0; r < rules.length; r += 1) {
      const rule = rules[r];
      if ('style' in rule && (rule as CSSStyleRule).style) {
        const style = (rule as CSSStyleRule).style;
        for (let p = 0; p < style.length; p += 1) {
          const propName = style[p];
          if (propName && propName.startsWith('--') && !seenVars.has(propName)) {
            seenVars.add(propName);
            const resolved = rootComputed.getPropertyValue(propName).trim();
            if (resolved && UNSUPPORTED_COLOR_FN_RE.test(resolved)) {
              const safeVal = sanitizeUnsupportedColorFunctions(resolved, ctx, cache);
              rootVarOverrides.push(`  ${propName}: ${safeVal} !important;`);
            }
          }
        }
      }
      if ('cssRules' in rule) {
        try {
          collectCustomProps((rule as CSSGroupingRule).cssRules);
        } catch {
          // ignore cross-origin nested rules
        }
      }
    }
  };

  for (let s = 0; s < document.styleSheets.length; s += 1) {
    try {
      collectCustomProps(document.styleSheets[s].cssRules);
    } catch {
      // ignore cross-origin stylesheets
    }
  }

  // 2. Làm sạch các thẻ <style> nội tuyến trong tài liệu clone
  clonedDoc.querySelectorAll('style').forEach((styleEl) => {
    const cssText = styleEl.textContent || '';
    if (UNSUPPORTED_COLOR_FN_RE.test(cssText) || /\bin\s+(?:oklch|oklab)\b/i.test(cssText)) {
      styleEl.textContent = sanitizeUnsupportedColorFunctions(cssText, ctx, cache);
    }
  });

  if (rootVarOverrides.length > 0 && clonedDoc.head) {
    const overrideStyle = clonedDoc.createElement('style');
    overrideStyle.textContent = `:root, :host {\n${rootVarOverrides.join('\n')}\n}`;
    clonedDoc.head.appendChild(overrideStyle);
  }

  // 3. Quét computedStyle của html, body, chuỗi cha và toàn bộ cây phần tử mục tiêu
  const elementsToSanitize = new Set<HTMLElement>();
  if (clonedDoc.documentElement) elementsToSanitize.add(clonedDoc.documentElement);
  if (clonedDoc.body) elementsToSanitize.add(clonedDoc.body);

  if (rootElement) {
    let cur: HTMLElement | null = rootElement;
    while (cur) {
      elementsToSanitize.add(cur);
      cur = cur.parentElement;
    }
    rootElement.querySelectorAll<HTMLElement>('*').forEach((el) => {
      elementsToSanitize.add(el);
    });
  }

  elementsToSanitize.forEach((el) => {
    let cs: CSSStyleDeclaration;
    try {
      cs = clonedWin.getComputedStyle(el);
    } catch {
      return;
    }
    for (const prop of COLOR_STYLE_PROPS) {
      const val = String(cs[prop.camel] || '');
      if (val && (UNSUPPORTED_COLOR_FN_RE.test(val) || /\bin\s+(?:oklch|oklab)\b/i.test(val))) {
        const safe = sanitizeUnsupportedColorFunctions(val, ctx, cache);
        el.style.setProperty(prop.css, safe, 'important');
      }
    }
  });
}

/**
 * Render phần tử DOM ra Canvas an toàn với Tailwind CSS v4 (tự chuyển đổi oklch/oklab sang rgb/rgba)
 */
export async function renderElementToCanvas(
  element: HTMLElement,
  options?: {
    scale?: number;
    windowWidth?: number;
    onCloneElement?: (clonedDoc: Document, clonedEl: HTMLElement | null) => void;
  }
): Promise<HTMLCanvasElement> {
  const markerAttr = 'data-pdf-capture-target';
  const markerVal = `capture-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  element.setAttribute(markerAttr, markerVal);

  try {
    return await html2canvas(element, {
      scale: options?.scale ?? 2,
      useCORS: true,
      logging: false,
      backgroundColor: '#ffffff',
      windowWidth: options?.windowWidth,
      onclone: (clonedDoc) => {
        const clonedEl = clonedDoc.querySelector<HTMLElement>(`[${markerAttr}="${markerVal}"]`);
        sanitizeClonedDocumentColors(clonedDoc, clonedEl);
        options?.onCloneElement?.(clonedDoc, clonedEl);
      },
    });
  } finally {
    element.removeAttribute(markerAttr);
  }
}

/**
 * Tạo đối tượng jsPDF khổ A4 từ phần tử DOM #printable-order-a4 để dùng cho tải về máy hoặc lưu lên Server
 */
export async function generateOrderPdfDocument(elementId: string): Promise<jsPDF | null> {
  const element = document.getElementById(elementId);
  if (!element) {
    console.error(`Không tìm thấy phần tử DOM với ID: #${elementId}`);
    return null;
  }

  try {
    const canvas = await renderElementToCanvas(element, {
      scale: 2,
      windowWidth: 1024,
      onCloneElement: (_clonedDoc, clonedEl) => {
        if (clonedEl) {
          clonedEl.style.width = '794px';
          clonedEl.style.maxWidth = '794px';
          clonedEl.style.minHeight = '1123px';
          clonedEl.style.boxShadow = 'none';
          clonedEl.style.border = 'none';
          clonedEl.style.margin = '0';
        }
      },
    });

    const imgData = canvas.toDataURL('image/png');
    const pdf = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: 'a4',
    });

    const pageWidth = 210;
    const pageHeight = 297;
    const rawHeight = (canvas.height * pageWidth) / canvas.width;
    const finalWidth = rawHeight > pageHeight ? (canvas.width * pageHeight) / canvas.height : pageWidth;
    const finalHeight = rawHeight > pageHeight ? pageHeight : rawHeight;
    const offsetX = (pageWidth - finalWidth) / 2;

    pdf.addImage(imgData, 'PNG', offsetX, 0, finalWidth, finalHeight);
    return pdf;
  } catch (err) {
    console.error('Lỗi khi tạo tài liệu PDF:', err);
    return null;
  }
}

export async function generateOrderPdfDataUrl(elementId: string): Promise<string | null> {
  const pdf = await generateOrderPdfDocument(elementId);
  if (!pdf) return null;
  return pdf.output('datauristring');
}

/**
 * Xuất tệp PDF trực tiếp xuất máy (.pdf) chuẩn khổ A4
 * Bắt hình ảnh phần tử DOM A4 và tạo tệp PDF đúng khổ 210 x 297 mm
 */
export async function downloadOrderPdf(elementId: string, fileName: string): Promise<boolean> {
  const pdf = await generateOrderPdfDocument(elementId);
  if (!pdf) return false;
  pdf.save(fileName.endsWith('.pdf') ? fileName : `${fileName}.pdf`);
  return true;
}

/**
 * Tạo tệp PDF Giấy phép rời cảng khổ A4 (hỗ trợ đầy đủ tiếng Việt qua Canvas)
 * để tự động lưu trữ vào Server khi hồ sơ được duyệt hoặc phát hành giấy phép.
 */
export function buildPermitArchivePdfBlob(
  trip: TripRecord,
  vessel?: Vessel,
  options?: { omitIslandInfo?: boolean }
): { fileName: string; blob: Blob } {
  const shouldOmitIslandInfo = options?.omitIslandInfo ?? true;
  const departurePortText = resolvePermitDeparturePort(trip, {
    omitIslandInfo: shouldOmitIslandInfo,
  });
  const arrivalPortText = resolvePermitArrivalPort(trip, {
    omitIslandInfo: shouldOmitIslandInfo,
  });
  const routeText = shouldOmitIslandInfo
    ? `${departurePortText} → ${arrivalPortText}`
    : trip.routeName || `${departurePortText} → ${arrivalPortText}`;
  const signerCfg = repository.getPermitSignerConfig();
  const signerName =
    !trip.approvedByName ||
    trip.approvedByName === 'Phạm Minh Đức' ||
    trip.approvedByName === 'Lãnh đạo Sở Xây dựng'
      ? signerCfg.name
      : trip.approvedByName;
  const permitNo = trip.orderNumber || `DU_THAO_${trip.tripNumber}`;
  const safePermitNo = permitNo.replace(/[\/\\\s]+/g, '_');
  const fileName = trip.orderNumber
    ? `Giay_Phep_Roi_Cang_${safePermitNo}.pdf`
    : `Du_Thao_Giay_Phep_${trip.tripNumber}.pdf`;

  const pdf = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = 1240;
    canvas.height = 1754;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Khung viền trang chuẩn giấy phép
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 4;
      ctx.strokeRect(56, 56, canvas.width - 112, canvas.height - 112);

      ctx.fillStyle = '#0f172a';
      ctx.textAlign = 'center';
      ctx.font = 'normal 22px "Times New Roman", serif';
      ctx.fillText('ỦY BAN NHÂN DÂN TỈNH QUẢNG NGÃI', 330, 125);
      ctx.font = 'bold 24px "Times New Roman", serif';
      ctx.fillText('SỞ XÂY DỰNG', 330, 160);
      const orgLineWidth = ctx.measureText('SỞ XÂY DỰNG').width / 3;
      ctx.fillRect(330 - orgLineWidth / 2, 170, orgLineWidth, 2);
      ctx.font = 'normal 21px "Times New Roman", serif';
      ctx.fillText(`Số: ${trip.orderNumber || '(Dự thảo trình Office)'}`, 330, 200);

      ctx.font = 'bold 22px "Times New Roman", serif';
      ctx.fillText('CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM', 890, 125);
      ctx.font = 'bold 23px "Times New Roman", serif';
      ctx.fillText('Độc lập - Tự do - Hạnh phúc', 890, 160);
      ctx.fillRect(745, 170, 290, 2);

      const issuedRef = trip.issuedAt ? new Date(trip.issuedAt) : new Date();
      const dd = String(issuedRef.getDate()).padStart(2, '0');
      const mm = String(issuedRef.getMonth() + 1).padStart(2, '0');
      const yyyy = issuedRef.getFullYear();
      ctx.font = 'italic 21px "Times New Roman", serif';
      ctx.fillText(`Quảng Ngãi, ngày ${dd} tháng ${mm} năm ${yyyy}`, 890, 208);

      ctx.font = 'bold 34px "Times New Roman", serif';
      ctx.fillText('GIẤY PHÉP RỜI CẢNG, BẾN THỦY NỘI ĐỊA', canvas.width / 2, 300);
      ctx.font = 'bold 24px "Times New Roman", serif';
      ctx.fillText(
        shouldOmitIslandInfo
          ? '(PORT CLEARANCE — TUYẾN VR-SB)'
          : '(PORT CLEARANCE — TUYẾN VR-SB ĐẢO LỚN – ĐẢO BÉ)',
        canvas.width / 2,
        340
      );

      // Nội dung chính
      ctx.textAlign = 'left';
      const rows: Array<[string, string]> = [
        ['Mã hồ sơ chuyến:', trip.tripNumber],
        ['Tên phương tiện / Số đăng ký:', `${trip.vesselName} (${trip.vesselRegNumber})`],
        ['Loại phương tiện:', vessel?.vesselType || 'Tàu khách VR-SB'],
        ['Thuyền trưởng:', trip.captainName || '---'],
        ['Tuyến hành trình:', routeText],
        ['Cảng rời → Cảng đến:', `${departurePortText} → ${arrivalPortText}`],
        ['Thời gian rời cảng dự kiến:', `${departurePortText}, lúc ${formatTime(trip.scheduledDepartureTime)} ngày ${formatDate(trip.scheduledDepartureTime)}`],
        ['Số thuyền viên / Hành khách:', `${trip.crewMembers?.length || 0} thuyền viên · ${trip.passengerCount || 0} hành khách`],
        ['Khối lượng hàng hóa:', `${Number(trip.cargoTons || 0).toFixed(1)} tấn`],
        ['Hiệu lực Giấy phép (24 giờ):', trip.orderValidUntil ? `${formatTime(trip.orderValidUntil)} ngày ${formatDate(trip.orderValidUntil)}` : 'Theo quy định 24 giờ kể từ lúc phát hành'],
        ['Mã xác thực QR:', trip.verificationCode || trip.orderNumber || trip.tripNumber],
        [
          'Kiểm tra thời tiết (R7):',
          trip.weatherCheckRecord
            ? `Gió cấp ${trip.weatherCheckRecord.windForceBeaufort}, sóng ${Number(trip.weatherCheckRecord.waveHeightMeters).toFixed(1)}m (${trip.weatherCheckRecord.isSafe ? 'Đạt an toàn' : 'Không đạt'}) — ${trip.weatherCheckRecord.checkedByName}`
            : 'Đã ghi nhận theo thời gian thực',
        ],
      ];

      let y = 420;
      for (const [label, value] of rows) {
        ctx.font = 'bold 23px "Times New Roman", serif';
        ctx.fillText(label, 105, y);
        ctx.font = 'normal 23px "Times New Roman", serif';
        ctx.fillText(String(value).slice(0, 68), 475, y);
        y += 58;
      }

      // Khối chữ ký
      ctx.textAlign = 'center';
      ctx.font = 'bold 23px "Times New Roman", serif';
      if (signerCfg.authority) {
        ctx.fillText(signerCfg.authority, 890, 1260);
        ctx.fillText(signerCfg.title, 890, 1295);
      } else {
        ctx.fillText(signerCfg.title, 890, 1275);
      }
      ctx.font = 'italic 20px "Times New Roman", serif';
      ctx.fillText('(Bản lưu trữ điện tử tự động trên Server theo quy định 5 năm)', 890, 1335);
      ctx.font = 'bold 26px "Times New Roman", serif';
      ctx.fillText(signerName, 890, 1465);

      // Chân trang lưu trữ
      ctx.textAlign = 'left';
      ctx.font = 'italic 18px "Times New Roman", serif';
      ctx.fillStyle = '#475569';
      ctx.fillText(
        `Lưu trữ tự động trên Server: CAPLENHVAORA/${trip.tripNumber}/lenh-cap-phep/${fileName}`,
        105,
        1625
      );
      ctx.fillText(
        'Thời hạn lưu trữ: 05 năm theo quy định chứng từ hàng hải · Ẩn danh dữ liệu cá nhân sau 12 tháng (NĐ 356/2025/NĐ-CP).',
        105,
        1658
      );

      const imgData = canvas.toDataURL('image/jpeg', 0.92);
      pdf.addImage(imgData, 'JPEG', 0, 0, 210, 297);
    }
  }

  return {
    fileName,
    blob: pdf.output('blob'),
  };
}

