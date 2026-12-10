'use strict';

// Spec §7.2: Timestamps are always sent as YYYY-MM-DDTHH:MM:SS+06:00 (whole seconds, Bangladesh time)
const DHAKA_TS_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const daysInMonth = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return day <= daysInMonth[month - 1];
}

/**
 * Parses a strict YYYY-MM-DD date string.
 * Returns { year, month, day, utcMidnightMs } or null if invalid.
 */
function parseDateOnly(str) {
  if (typeof str !== 'string') {
    return null;
  }
  const match = DATE_ONLY_REGEX.exec(str);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) {
    return null;
  }
  return {
    year,
    month,
    day,
    utcMidnightMs: Date.UTC(year, month - 1, day),
  };
}

/**
 * Parses a strict YYYY-MM-DDTHH:MM:SS+06:00 Dhaka timestamp string.
 * Returns { epochMs, year, month, day, hour, minute, second, dhakaHourKey, dhakaDateMidnightMs }
 * or null if invalid.
 */
function parseDhakaTimestamp(str) {
  if (typeof str !== 'string') {
    return null;
  }
  const match = DHAKA_TS_REGEX.exec(str);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (!isValidCalendarDate(year, month, day)) {
    return null;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  // Dhaka is UTC+06:00
  const epochMs =
    Date.UTC(year, month - 1, day, hour, minute, second) - 6 * 3600 * 1000;
  const dhakaDateMidnightMs = Date.UTC(year, month - 1, day);
  // YYYY-MM-DDTHH in Dhaka time (used for hold_capacity_per_hour buckets)
  const dhakaHourKey = str.slice(0, 13);

  return {
    epochMs,
    year,
    month,
    day,
    hour,
    minute,
    second,
    dhakaHourKey,
    dhakaDateMidnightMs,
  };
}

module.exports = {
  isLeapYear,
  isValidCalendarDate,
  parseDateOnly,
  parseDhakaTimestamp,
};
