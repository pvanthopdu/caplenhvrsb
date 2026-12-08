/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type NameMatchStatus = 'MATCH' | 'PARTIAL' | 'MISMATCH' | 'UNREADABLE';

export function normalizeVietnameseText(input: string): string {
  return String(input || '')
    .trim()
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function normalizeVietnameseWithDiacritics(input: string): string {
  return String(input || '')
    .trim()
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * So sánh họ và tên người trên giấy chứng nhận với tên chọn từ danh bạ.
 * Xử lý hoa/thường, khoảng trắng thừa, thiếu dấu và lệch chữ đệm.
 */
export function compareCrewCertificateName(
  extractedNameRaw?: string,
  expectedNameRaw?: string
): {
  status: NameMatchStatus;
  note: string;
} {
  const extractedDisplay = String(extractedNameRaw || '').trim();
  const expectedDisplay = String(expectedNameRaw || '').trim();

  if (!extractedDisplay) {
    return {
      status: 'UNREADABLE',
      note: 'AI chưa đọc rõ họ và tên trên giấy chứng nhận. Vui lòng kiểm tra ảnh/PDF rõ nét hơn.',
    };
  }
  if (!expectedDisplay) {
    return {
      status: 'PARTIAL',
      note: `AI đọc được tên trên giấy chứng nhận là "${extractedDisplay}", nhưng ô họ tên thuyền viên chưa có dữ liệu để đối chiếu.`,
    };
  }

  const exactExtracted = normalizeVietnameseWithDiacritics(extractedDisplay);
  const exactExpected = normalizeVietnameseWithDiacritics(expectedDisplay);

  if (exactExtracted === exactExpected) {
    return {
      status: 'MATCH',
      note: `Khớp chính xác: "${extractedDisplay}" trên giấy chứng nhận trùng với "${expectedDisplay}" từ danh bạ.`,
    };
  }

  const asciiExtracted = normalizeVietnameseText(extractedDisplay);
  const asciiExpected = normalizeVietnameseText(expectedDisplay);

  if (asciiExtracted && asciiExtracted === asciiExpected) {
    return {
      status: 'MATCH',
      note: `Khớp tên (không phân biệt hoa/thường/dấu): "${extractedDisplay}" trùng với "${expectedDisplay}".`,
    };
  }

  const tokensExtracted = asciiExtracted.split(' ').filter(Boolean);
  const tokensExpected = asciiExpected.split(' ').filter(Boolean);
  const commonTokens = tokensExtracted.filter((t) => tokensExpected.includes(t));
  const maxLen = Math.max(tokensExtracted.length, tokensExpected.length, 1);
  const overlapRatio = commonTokens.length / maxLen;

  if (
    overlapRatio >= 0.65 &&
    tokensExtracted[0] === tokensExpected[0] &&
    tokensExtracted[tokensExtracted.length - 1] === tokensExpected[tokensExpected.length - 1]
  ) {
    return {
      status: 'PARTIAL',
      note: `Khớp gần đúng: Giấy CN ghi "${extractedDisplay}", danh bạ ghi "${expectedDisplay}". Vui lòng kiểm tra lại chữ đệm/chính tả.`,
    };
  }

  return {
    status: 'MISMATCH',
    note: `Cảnh báo chưa khớp tên: AI nhận dạng trên giấy chứng nhận là "${extractedDisplay}", khác với tên chọn từ danh bạ "${expectedDisplay}" (AI có thể nhận dạng chưa chính xác, vui lòng kiểm tra lại).`,
  };
}

/**
 * Chuẩn hóa chuỗi ngày (YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY) sang YYYY-MM-DD an toàn.
 */
export function normalizeExtractedIsoDate(raw?: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';

  // YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (dmyMatch) {
    const d = Number(dmyMatch[1]);
    const m = Number(dmyMatch[2]);
    const y = Number(dmyMatch[3]);
    if (y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  return '';
}

/**
 * Đối chiếu tên phương tiện hoặc số đăng ký đọc từ giấy tờ tàu.
 */
export function compareVesselDocumentIdentity(params: {
  extractedVesselName?: string;
  extractedVesselRegNumber?: string;
  expectedVesselName?: string;
  expectedVesselRegNumber?: string;
}): {
  status: NameMatchStatus;
  note: string;
} {
  const extName = String(params.extractedVesselName || '').trim();
  const extReg = String(params.extractedVesselRegNumber || '').trim();
  const expName = String(params.expectedVesselName || '').trim();
  const expReg = String(params.expectedVesselRegNumber || '').trim();

  if (!extName && !extReg) {
    return {
      status: 'UNREADABLE',
      note: 'AI chưa đọc rõ tên phương tiện hoặc số đăng ký trên giấy tờ. Vui lòng kiểm tra thủ công.',
    };
  }

  const normReg = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');
  const regMatches = Boolean(extReg && expReg && normReg(extReg) === normReg(expReg));
  const nameMatches = Boolean(
    extName &&
      expName &&
      (normalizeVietnameseText(extName) === normalizeVietnameseText(expName) ||
        normalizeVietnameseText(extName).includes(normalizeVietnameseText(expName)) ||
        normalizeVietnameseText(expName).includes(normalizeVietnameseText(extName)))
  );

  if (regMatches && (nameMatches || !extName)) {
    return {
      status: 'MATCH',
      note: `Khớp phương tiện: ${extName || expName}${extReg ? ` (${extReg})` : ''}.`,
    };
  }
  if (nameMatches && !extReg) {
    return {
      status: 'MATCH',
      note: `Khớp tên phương tiện: "${extName}".`,
    };
  }
  if (regMatches || nameMatches) {
    return {
      status: 'PARTIAL',
      note: `Khớp một phần: Giấy tờ ghi "${extName || '—'}" (${extReg || '—'}), hồ sơ chọn "${expName}" (${expReg}).`,
    };
  }

  return {
    status: 'MISMATCH',
    note: `Cảnh báo chưa khớp phương tiện: AI nhận dạng trên giấy tờ là "${extName || '—'}" (${extReg || '—'}), khác với tàu đang khai "${expName}" (${expReg}) (AI có thể nhận dạng chưa chính xác, vui lòng kiểm tra lại).`,
  };
}
