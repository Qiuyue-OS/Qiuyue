import {
  DEFAULT_TIME_ZONE,
  RECORD_LINE_LIMIT,
  RECORD_QUOTE_LIMIT,
  actionOperation,
  clipRecordText,
  dayStartMs,
  emojiLabel,
  formatChatRecordLegend,
  isValidTimeZone,
  recordClock as sdkRecordClock,
  recordDay as sdkRecordDay,
  recordDetails,
  recordOffset as sdkRecordOffset,
  recordParts as sdkRecordParts,
  recordTime as sdkRecordTime,
  type ChatRecordContext,
  type ChatRecordFormatter,
  type ChatRecordPage,
  type ChatRecordSession,
  type ChatRecordStore,
  type ZonedParts,
} from '@qiuyue-os/app-sdk';

export {
  DEFAULT_TIME_ZONE,
  RECORD_LINE_LIMIT,
  RECORD_QUOTE_LIMIT,
  actionOperation,
  clipRecordText,
  dayStartMs,
  emojiLabel,
  formatChatRecordLegend,
  isValidTimeZone,
  recordDetails,
  type ChatRecordContext,
  type ChatRecordFormatter,
  type ChatRecordPage,
  type ChatRecordSession,
  type ChatRecordStore,
  type ZonedParts,
};

let activeTimeZone = DEFAULT_TIME_ZONE;

/** Temporarily bind a timezone for synchronous record formatters that call recordDay/recordClock without an explicit zone. */
export function withRecordTimeZone<T>(timeZone: string, fn: () => T): T {
  const previous = activeTimeZone;
  activeTimeZone = timeZone;
  try { return fn(); }
  finally { activeTimeZone = previous; }
}

/** Wall-clock date/time parts and exact UTC offset for a timestamp in any IANA timezone. */
export function recordParts(at: number, timeZone = activeTimeZone): ZonedParts {
  return sdkRecordParts(at, timeZone);
}

/** Local wall-clock time; the record is read in the same zone as runtime_data (default Asia/Shanghai). */
export const recordTime = (at: number, timeZone = activeTimeZone) => sdkRecordTime(at, timeZone);
export const recordClock = (at: number, timeZone = activeTimeZone) => sdkRecordClock(at, timeZone);
export const recordDay = (at: number, timeZone = activeTimeZone) => sdkRecordDay(at, timeZone);
export const recordOffset = (at: number, timeZone = activeTimeZone) => sdkRecordOffset(at, timeZone);
