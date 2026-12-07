import type { PopupMeasurement, PreparedVideo } from '../background-types';

export interface TitleNonceReply {
  ok?: boolean;
  originalTitle?: string;
}

function asReply<T>(value: unknown): T | null {
  return value !== null && typeof value === 'object' ? (value as T) : null;
}

export function readMeasurementReply(value: unknown): PopupMeasurement | null {
  return asReply<PopupMeasurement>(value);
}

export function readPrepareReply(value: unknown): PreparedVideo | null {
  return asReply<PreparedVideo>(value);
}

export function readTitleNonceReply(value: unknown): TitleNonceReply | null {
  return asReply<TitleNonceReply>(value);
}
