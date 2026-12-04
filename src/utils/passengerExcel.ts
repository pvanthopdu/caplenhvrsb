/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as XLSX from 'xlsx';
import { Passenger } from '../types';

/**
 * Chuẩn hóa chuỗi tiếng Việt để so khớp tiêu đề cột Excel (bỏ dấu, chữ thường, gọn khoảng trắng).
 */
function normalizeHeaderText(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9/\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Phân tích giá trị cột "Năm sinh" hỗ trợ:
 * - dd/mm/yyyy, d/m/yyyy, dd-mm-yyyy, dd.mm.yyyy (VD: 10/10/1980)
 * - yyyy-mm-dd hoặc yyyy/mm/dd
 * - 4 chữ số năm (VD: 1980)
 * - Số serial ngày của Excel (VD: 29504 -> 10/10/1980)
 */
export function parseBirthValue(rawValue: unknown, formattedValue?: string): {
  birthYear: number;
  birthDate?: string;
} {
  const formatted = String(formattedValue ?? '').trim();
  const rawStr = formatted || String(rawValue ?? '').trim();

  // 1. Nếu là đối tượng Date hoặc số serial ngày Excel
  if (rawValue instanceof Date && !Number.isNaN(rawValue.getTime())) {
    const d = rawValue.getDate();
    const m = rawValue.getMonth() + 1;
    const y = rawValue.getFullYear();
    if (y >= 1900 && y <= 2100) {
      return { birthYear: y, birthDate: `${pad2(d)}/${pad2(m)}/${y}` };
    }
  }

  if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
    if (rawValue >= 1900 && rawValue <= 2100 && Number.isInteger(rawValue)) {
      return { birthYear: rawValue, birthDate: String(rawValue) };
    }
    if (rawValue > 1000 && rawValue < 90000) {
      const parsed = XLSX.SSF.parse_date_code(rawValue);
      if (parsed && parsed.y >= 1900 && parsed.y <= 2100) {
        return {
          birthYear: parsed.y,
          birthDate: `${pad2(parsed.d)}/${pad2(parsed.m)}/${parsed.y}`,
        };
      }
    }
  }

  if (!rawStr) {
    return { birthYear: 0 };
  }

  // 2. dd/mm/yyyy hoặc d-m-yyyy hoặc d.m.yyyy
  const dmyMatch = rawStr.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})$/);
  if (dmyMatch) {
    const d = Number(dmyMatch[1]);
    const m = Number(dmyMatch[2]);
    let y = Number(dmyMatch[3]);
    if (y < 100) {
      y += y >= 30 ? 1900 : 2000;
    }
    // Xử lý trường hợp Excel US locale định dạng m/d/yy nếu giá trị giữa > 12
    const finalD = m > 12 && d <= 12 ? m : d;
    const finalM = m > 12 && d <= 12 ? d : m;
    if (y >= 1900 && y <= 2100 && finalM >= 1 && finalM <= 12 && finalD >= 1 && finalD <= 31) {
      return {
        birthYear: y,
        birthDate: `${pad2(finalD)}/${pad2(finalM)}/${y}`,
      };
    }
  }

  // 3. yyyy-mm-dd hoặc yyyy/mm/dd
  const ymdMatch = rawStr.match(/^(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})$/);
  if (ymdMatch) {
    const y = Number(ymdMatch[1]);
    const m = Number(ymdMatch[2]);
    const d = Number(ymdMatch[3]);
    if (y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return {
        birthYear: y,
        birthDate: `${pad2(d)}/${pad2(m)}/${y}`,
      };
    }
  }

  // 4. Chuỗi chỉ gồm 4 chữ số năm hoặc chứa năm 4 chữ số
  const yearMatch = rawStr.match(/\b(19\d{2}|20\d{2})\b/);
  if (yearMatch) {
    const y = Number(yearMatch[1]);
    return { birthYear: y, birthDate: rawStr };
  }

  return { birthYear: 0, birthDate: rawStr };
}

function isVietnamNationality(nationality: string): boolean {
  const norm = normalizeHeaderText(nationality);
  if (!norm) return true;
  return (
    norm === 'viet nam' ||
    norm === 'vietnam' ||
    norm === 'vn' ||
    norm === 'vietnamese' ||
    norm.includes('viet nam') ||
    norm.includes('vietnam')
  );
}

function parseGenderValue(raw: string): 'NAM' | 'NU' | 'KHAC' {
  const norm = normalizeHeaderText(raw);
  if (!norm) return 'NAM';
  if (norm === 'nu' || norm === 'f' || norm === 'female' || norm.includes('nu')) return 'NU';
  if (norm === 'khac' || norm === 'other') return 'KHAC';
  return 'NAM';
}

interface ColumnMap {
  tt?: number;
  fullName: number;
  birth?: number;
  address?: number;
  nationality?: number;
  idNumber?: number;
  gender?: number;
  phone?: number;
  notes?: number;
}

const FOOTER_SKIP_PATTERNS = [
  'tong cong',
  'tong so',
  'nguoi lap',
  'thuyen truong',
  'chu tau',
  'dai dien',
  'ky ten',
  'ghi chu chung',
];

function isSkippableNonDataRow(nameText: string, ttText: string): boolean {
  const normName = normalizeHeaderText(nameText);
  const normTt = normalizeHeaderText(ttText);
  if (!normName) return true;
  if (normName === 'ho va ten' || normName === 'ho ten' || normName === 'danh sach khach hang') {
    return true;
  }
  return FOOTER_SKIP_PATTERNS.some(
    (kw) => normName.startsWith(kw) || normTt.startsWith(kw)
  );
}

/**
 * Tải file Excel mẫu "DANH SÁCH KHÁCH HÀNG" khớp chính xác bố cục 6 cột:
 * Hàng 1 (gộp A1:F1): DANH SÁCH KHÁCH HÀNG
 * Hàng 2 (tiêu đề): TT | HỌ VÀ TÊN | Năm sinh | Địa chỉ | Quốc Tịch | CCCD/Hộ chiếu
 * Hàng 3..12: các dòng trống đánh số sẵn 1..10 (cột Năm sinh & CCCD/Hộ chiếu định dạng Text để không mất số 0 đầu).
 */
export function downloadPassengerExcelTemplate(): void {
  const aoa: string[][] = [
    ['DANH SÁCH KHÁCH HÀNG', '', '', '', '', ''],
    ['TT', 'HỌ VÀ TÊN', 'Năm sinh', 'Địa chỉ', 'Quốc Tịch', 'CCCD/Hộ chiếu'],
  ];

  for (let i = 1; i <= 10; i++) {
    aoa.push([String(i), '', '', '', '', '']);
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 5 } }];
  ws['!cols'] = [
    { wch: 6 },  // TT
    { wch: 28 }, // HỌ VÀ TÊN
    { wch: 16 }, // Năm sinh
    { wch: 28 }, // Địa chỉ
    { wch: 16 }, // Quốc Tịch
    { wch: 22 }, // CCCD/Hộ chiếu
  ];
  ws['!rows'] = [
    { hpt: 28 }, // Tiêu đề DANH SÁCH KHÁCH HÀNG
    { hpt: 24 }, // Dòng tiêu đề cột
  ];

  // Ép kiểu Text ('@') cho cột C (Năm sinh) và cột F (CCCD/Hộ chiếu) để giữ nguyên dd/mm/yyyy và số 0 đầu
  for (let r = 2; r < 102; r++) {
    for (const colIdx of [2, 5]) {
      const ref = XLSX.utils.encode_cell({ r, c: colIdx });
      if (!ws[ref]) {
        ws[ref] = { t: 's', v: '', z: '@' };
      } else {
        ws[ref].z = '@';
      }
    }
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'DANH_SACH_KHACH_HANG');
  XLSX.writeFile(wb, 'Mau_Danh_Sach_Khach_Hang.xlsx');
}

export interface ParsedPassengerExcelResult {
  passengers: Passenger[];
  skippedRows: number;
  detectedColumns: string[];
}

/**
 * Đọc file Excel danh sách hành khách (.xlsx / .xls / .csv) theo mẫu:
 *   Hàng 1: DANH SÁCH KHÁCH HÀNG (tùy chọn, có thể gộp ô A1:F1)
 *   Hàng 2: TT | HỌ VÀ TÊN | Năm sinh | Địa chỉ | Quốc Tịch | CCCD/Hộ chiếu
 * Đồng thời tương thích ngược với các file có thêm cột Giới tính / SĐT / Ghi chú hoặc tiêu đề đặt ở hàng 1.
 */
export function parsePassengerExcelBuffer(buffer: ArrayBuffer): ParsedPassengerExcelResult {
  const wb = XLSX.read(buffer, { type: 'array', cellDates: false });
  const firstSheetName = wb.SheetNames[0];
  if (!firstSheetName) {
    return { passengers: [], skippedRows: 0, detectedColumns: [] };
  }
  const ws = wb.Sheets[firstSheetName];
  if (!ws || !ws['!ref']) {
    return { passengers: [], skippedRows: 0, detectedColumns: [] };
  }

  const range = XLSX.utils.decode_range(ws['!ref']);
  const totalRows = range.e.r - range.s.r + 1;
  const totalCols = Math.max(range.e.c - range.s.c + 1, 6);

  const getCell = (absRow: number, absCol: number): XLSX.CellObject | undefined => {
    const ref = XLSX.utils.encode_cell({ r: absRow, c: absCol });
    return ws[ref];
  };

  const getCellText = (absRow: number, absCol: number): string => {
    const cell = getCell(absRow, absCol);
    if (!cell) return '';
    if (typeof cell.w === 'string' && cell.w.trim() !== '') {
      return cell.w.trim();
    }
    if (cell.v === undefined || cell.v === null) return '';
    return String(cell.v).trim();
  };

  // Quét tối đa 15 dòng đầu để tìm dòng tiêu đề cột
  let headerRowAbs = -1;
  let colMap: ColumnMap | null = null;
  let detectedColumns: string[] = [];

  const maxScanRow = Math.min(range.e.r, range.s.r + 14);
  for (let r = range.s.r; r <= maxScanRow; r++) {
    const candidate: Partial<ColumnMap> = {};
    const labels: string[] = [];
    let matchedCount = 0;

    for (let c = range.s.c; c <= range.e.c; c++) {
      const rawLabel = getCellText(r, c);
      if (!rawLabel) continue;
      const norm = normalizeHeaderText(rawLabel);

      if ((norm === 'tt' || norm === 'stt' || norm === 'so tt') && candidate.tt === undefined) {
        candidate.tt = c;
        matchedCount++;
        labels.push(rawLabel);
      } else if (
        (norm.includes('ho va ten') ||
          norm.includes('ho ten') ||
          norm === 'ten' ||
          norm.includes('hanh khach') ||
          norm.includes('khach hang') ||
          norm === 'fullname' ||
          norm === 'full name') &&
        !norm.includes('danh sach') &&
        candidate.fullName === undefined
      ) {
        candidate.fullName = c;
        matchedCount++;
        labels.push(rawLabel);
      } else if (
        (norm.includes('nam sinh') ||
          norm.includes('ngay sinh') ||
          norm.includes('sinh nhat') ||
          norm === 'dob' ||
          norm.includes('birth')) &&
        candidate.birth === undefined
      ) {
        candidate.birth = c;
        matchedCount++;
        labels.push(rawLabel);
      } else if (
        (norm.includes('dia chi') || norm.includes('noi o') || norm.includes('thuong tru') || norm.includes('address')) &&
        candidate.address === undefined
      ) {
        candidate.address = c;
        matchedCount++;
        labels.push(rawLabel);
      } else if (
        (norm.includes('quoc tich') || norm.includes('nationality') || norm.includes('quoc gia')) &&
        candidate.nationality === undefined
      ) {
        candidate.nationality = c;
        matchedCount++;
        labels.push(rawLabel);
      } else if (
        (norm.includes('cccd') ||
          norm.includes('ho chieu') ||
          norm.includes('cmnd') ||
          norm.includes('giay to') ||
          norm.includes('passport') ||
          norm === 'id' ||
          norm.includes('so dinh danh')) &&
        candidate.idNumber === undefined
      ) {
        candidate.idNumber = c;
        matchedCount++;
        labels.push(rawLabel);
      } else if ((norm.includes('gioi tinh') || norm === 'gender') && candidate.gender === undefined) {
        candidate.gender = c;
        matchedCount++;
        labels.push(rawLabel);
      } else if (
        (norm.includes('sdt') || norm.includes('dien thoai') || norm.includes('phone') || norm.includes('lien he')) &&
        candidate.phone === undefined
      ) {
        candidate.phone = c;
        matchedCount++;
        labels.push(rawLabel);
      } else if ((norm.includes('ghi chu') || norm.includes('note')) && candidate.notes === undefined) {
        candidate.notes = c;
        matchedCount++;
        labels.push(rawLabel);
      }
    }

    if (candidate.fullName !== undefined && matchedCount >= 2) {
      headerRowAbs = r;
      colMap = candidate as ColumnMap;
      detectedColumns = labels;
      break;
    }
  }

  // Fallback về đúng bố cục chuẩn 6 cột trong ảnh mẫu nếu không tìm thấy dòng tiêu đề tường minh
  let dataStartRowAbs = headerRowAbs >= 0 ? headerRowAbs + 1 : range.s.r;
  if (!colMap) {
    colMap = {
      tt: range.s.c + 0,
      fullName: range.s.c + 1,
      birth: range.s.c + 2,
      address: range.s.c + 3,
      nationality: range.s.c + 4,
      idNumber: range.s.c + 5,
    };
    // Bỏ qua dòng tiêu đề lớn "DANH SÁCH KHÁCH HÀNG" nếu nằm ở dòng đầu
    const firstRowNorm = normalizeHeaderText(getCellText(range.s.r, range.s.c));
    if (firstRowNorm.includes('danh sach') && totalRows > 1) {
      dataStartRowAbs = range.s.r + 1;
    }
    detectedColumns = ['TT', 'HỌ VÀ TÊN', 'Năm sinh', 'Địa chỉ', 'Quốc Tịch', 'CCCD/Hộ chiếu'];
  }

  const passengers: Passenger[] = [];
  let skippedRows = 0;
  const nowStamp = Date.now();

  for (let r = dataStartRowAbs; r <= range.e.r; r++) {
    const fullName = getCellText(r, colMap.fullName);
    const ttText = colMap.tt !== undefined ? getCellText(r, colMap.tt) : '';

    // Kiểm tra dòng hoàn toàn trống (hoặc chỉ có số TT trống tên)
    let hasAnyInfo = false;
    for (let c = range.s.c; c < range.s.c + totalCols; c++) {
      if (c === colMap.tt) continue;
      if (getCellText(r, c) !== '') {
        hasAnyInfo = true;
        break;
      }
    }
    if (!hasAnyInfo) continue;

    if (isSkippableNonDataRow(fullName, ttText)) {
      skippedRows++;
      continue;
    }

    // Năm sinh / Ngày sinh
    const birthCell = colMap.birth !== undefined ? getCell(r, colMap.birth) : undefined;
    const birthText = colMap.birth !== undefined ? getCellText(r, colMap.birth) : '';
    const { birthYear, birthDate } = parseBirthValue(birthCell?.v, birthText);

    // Địa chỉ
    const address = colMap.address !== undefined ? getCellText(r, colMap.address) : '';

    // Quốc tịch (để trống => mặc định Việt Nam)
    const rawNationality = colMap.nationality !== undefined ? getCellText(r, colMap.nationality) : '';
    const isForeigner = rawNationality ? !isVietnamNationality(rawNationality) : false;
    const nationality = rawNationality || 'Việt Nam';

    // CCCD / Hộ chiếu (giữ nguyên số 0 đầu)
    let idNumber = '';
    if (colMap.idNumber !== undefined) {
      const idCell = getCell(r, colMap.idNumber);
      if (idCell) {
        if (idCell.t === 's' && typeof idCell.v === 'string') {
          idNumber = idCell.v.trim();
        } else if (typeof idCell.w === 'string' && idCell.w.trim() !== '') {
          idNumber = idCell.w.trim();
        } else if (idCell.v !== undefined && idCell.v !== null) {
          idNumber = String(idCell.v).trim();
        }
      }
    }

    const gender = colMap.gender !== undefined ? parseGenderValue(getCellText(r, colMap.gender)) : 'NAM';
    const phone = colMap.phone !== undefined ? getCellText(r, colMap.phone) : '';
    const notes = colMap.notes !== undefined ? getCellText(r, colMap.notes) : '';

    passengers.push({
      id: `PAX-IMP-${nowStamp}-${r}-${passengers.length + 1}`,
      fullName,
      birthYear,
      birthDate: birthDate || (birthYear > 0 ? String(birthYear) : undefined),
      gender,
      phone,
      idNumber,
      isForeigner,
      passportNumber: isForeigner && idNumber ? idNumber : undefined,
      nationality,
      address,
      notes: notes || undefined,
      isBoarded: false,
    });
  }

  return {
    passengers,
    skippedRows,
    detectedColumns,
  };
}
