/**
 * Early closes for replays.
 *
 * Stored option quotes run to 16:00 ET on every session. On an early-close day
 * the last quote is repeated after the market has closed, so those rows look
 * like prices nobody could trade at.
 */
import {
  XNYS_SESSION_CALENDAR_SUPPORTED_FROM_V2,
  XNYS_SESSION_CALENDAR_SUPPORTED_THROUGH_V2,
  isEarlyCloseSessionV2,
} from "@tradeblocks/lib";
import type { QuoteRow } from "../market/stores/types.ts";

/**
 * Last minute (ET) used on an early-close day: the equity close, as 16:00 is on
 * a full day. PM-settled options expiring that day settle on this close.
 */
export const EARLY_CLOSE_TIME = "13:00";

/** Whether `date` (YYYY-MM-DD) closed early. Throws when the calendar does not cover it. */
export function closedEarly(date: string): boolean {
  try {
    return isEarlyCloseSessionV2(date);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new Error(
      `Replay unavailable: the exchange calendar does not cover ${date} ` +
        `(${XNYS_SESSION_CALENDAR_SUPPORTED_FROM_V2} to ${XNYS_SESSION_CALENDAR_SUPPORTED_THROUGH_V2}), ` +
        "so it is not known when that session closed.",
      { cause: error },
    );
  }
}

/**
 * For imports: whether `date` is known to have closed early. A date the calendar
 * does not cover counts as a full day, which is the stricter reading there.
 */
export function knownEarlyClose(date: string): boolean {
  try {
    return isEarlyCloseSessionV2(date);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}

/** The rows quoted up to each session's close. Full days keep every row. */
export function quotesUntilClose(rows: QuoteRow[]): QuoteRow[] {
  const early = new Map<string, boolean>();
  return rows.filter((row) => {
    const date = row.timestamp.slice(0, 10);
    let isEarly = early.get(date);
    if (isEarly === undefined) {
      isEarly = closedEarly(date);
      early.set(date, isEarly);
    }
    return !isEarly || row.timestamp.slice(11, 16) <= EARLY_CLOSE_TIME;
  });
}

/** What a replay says about an early close; `asked` is an entry or exit time after it. */
export function earlyCloseNote(
  date: string,
  asked: { entry?: string; exit?: string } = {},
): string {
  const times = [
    ...(asked.entry ? [`the entry at ${asked.entry}`] : []),
    ...(asked.exit ? [`the exit at ${asked.exit}`] : []),
  ];
  return (
    `The market closed early on ${date}, at ${EARLY_CLOSE_TIME} ET. Quotes after that are not used` +
    (times.length > 0 ? `, so ${times.join(" and ")} has no price.` : ".")
  );
}
