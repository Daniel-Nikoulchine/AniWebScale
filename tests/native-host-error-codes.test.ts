import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
const NATIVE_HOST_ERROR_CODES = {
  INVALID_JSON: 'invalid_json',
  UNKNOWN_TYPE: 'unknown_type',
  MESSAGE_TOO_LARGE: 'message_too_large',
  INVALID_REQUEST: 'invalid_request',
  INVALID_DATA: 'invalid_data',
  INFERENCE_FAILED: 'inference_failed',
  DMA_BUF_UNSUPPORTED: 'dma_buf_unsupported',
  SHM_PATH_REJECTED: 'shm_path_rejected',
  SHM_OPEN_FAILED: 'shm_open_failed',
  SHM_READ_FAILED: 'shm_read_failed',
  SHM_WRITE_FAILED: 'shm_write_failed',
  SHM_WRITE_INCOMPLETE: 'shm_write_incomplete',
} as const;

function headerCodes(): string[] {
  const header = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../native/include/anime4k/native_error_codes.hpp'),
    'utf8',
  );
  const matches = [...header.matchAll(/inline constexpr char\s+\w+\[\]\s*=\s*"([a-z0-9_]+)"/g)].map(match => match[1]!);
  return [...new Set(matches)].sort();
}

describe('native host error-code drift', () => {
  it('matches native/include/anime4k/native_error_codes.hpp exactly', () => {
    const expected = Object.values(NATIVE_HOST_ERROR_CODES).sort();
    expect(headerCodes()).toEqual(expected);
  });

  it('covers the transport and protocol verdicts the host emits', () => {
    const values = new Set<string>(Object.values(NATIVE_HOST_ERROR_CODES));
    for (const code of [
      'invalid_json',
      'unknown_type',
      'message_too_large',
      'invalid_request',
      'invalid_data',
      'inference_failed',
      'dma_buf_unsupported',
      'shm_path_rejected',
      'shm_open_failed',
      'shm_read_failed',
      'shm_write_failed',
      'shm_write_incomplete',
    ]) {
      expect(values.has(code)).toBe(true);
    }
  });
});
