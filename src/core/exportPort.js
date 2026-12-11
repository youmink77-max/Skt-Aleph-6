/**
 * @fileoverview 서버 DB 전체 데이터 단일 JSON 파일 내보내기 모듈 (T06-C36).
 */

import { buildExportPayload, getTodayKST } from './pdsEngine.js';

/**
 * 전체 데이터를 단일 JSON 파일로 브라우저에서 내려받습니다.
 * @param {object} data
 * @returns {{ filename: string, byteLength: number, payload: object }}
 */
export function downloadFullExportJson(data) {
  const todayKst = getTodayKST();
  const payload = buildExportPayload(data, todayKst);
  const jsonText = JSON.stringify(payload, null, 2);
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
  const filename = `pds-diary-export-${todayKst || 'snapshot'}.json`;

  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  return {
    filename,
    byteLength: new TextEncoder().encode(jsonText).length,
    payload
  };
}
