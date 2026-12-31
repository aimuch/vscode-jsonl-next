// The date functions of jq: strftime, strptime, gmtime, localtime, mktime.
// A "broken down time" is what jq uses: [year, month 0-11, day, hours, minutes, seconds, weekday, day of the year].

export type Broken = number[];

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_MS = 86_400_000;
const pad = (n: number, width = 2, fill = '0') => String(n).padStart(width, fill);

function utc(y: number, mo = 0, d = 1, h = 0, mi = 0, s = 0): number {
  const t = new Date(0);
  t.setUTCFullYear(y, mo, d);
  t.setUTCHours(h, mi, s);
  return t.getTime();
}

const dayOfYear = (y: number, mo: number, d: number) => Math.round((utc(y, mo, d) - utc(y)) / DAY_MS);

/** Seconds since 1970 → the parts, in UTC or in the zone of this computer. */
export function breakDown(seconds: number, local = false): Broken | null {
  const whole = Math.floor(seconds);
  const t = new Date(whole * 1000);
  if (Number.isNaN(t.getTime())) return null;
  const at = local ? new Date(whole * 1000 - t.getTimezoneOffset() * 60_000) : t;
  const [y, mo, d] = [at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()];
  return [y, mo, d, at.getUTCHours(), at.getUTCMinutes(), at.getUTCSeconds() + (seconds - whole), at.getUTCDay(), dayOfYear(y, mo, d)];
}

/** The parts → seconds since 1970 (parts that are not given are 0). */
export function toSeconds(b: Broken): number {
  return utc(b[0], b[1] ?? 0, b[2] ?? 0, b[3] ?? 0, b[4] ?? 0, Math.floor(b[5] ?? 0)) / 1000;
}

/** The ISO 8601 year and week of a day. */
function isoWeek(y: number, mo: number, d: number): [number, number] {
  const day = new Date(utc(y, mo, d));
  day.setUTCDate(day.getUTCDate() + 4 - (day.getUTCDay() || 7)); // the Thursday of that week
  const year = day.getUTCFullYear();
  return [year, Math.ceil(((day.getTime() - utc(year)) / DAY_MS + 1) / 7)];
}

/** `zone`: the name and offset (minutes east of UTC) for %Z and %z. */
export function strftime(b: Broken, format: string, zone: { name: string; offset: number } = { name: 'UTC', offset: 0 }): string {
  const [y, mo, d, h, mi, s] = [b[0], b[1] ?? 0, b[2] ?? 1, b[3] ?? 0, b[4] ?? 0, Math.floor(b[5] ?? 0)];
  const wday = b[6] ?? new Date(utc(y, mo, d)).getUTCDay();
  const yday = b[7] ?? dayOfYear(y, mo, d);
  const h12 = h % 12 || 12;
  const one = (c: string): string => {
    switch (c) {
      case 'a':
        return DAYS[wday].slice(0, 3);
      case 'A':
        return DAYS[wday];
      case 'b':
      case 'h':
        return MONTHS[mo].slice(0, 3);
      case 'B':
        return MONTHS[mo];
      case 'c':
        return all('%a %b %e %H:%M:%S %Y');
      case 'C':
        return pad(Math.floor(y / 100));
      case 'd':
        return pad(d);
      case 'D':
      case 'x':
        return all('%m/%d/%y');
      case 'e':
        return pad(d, 2, ' ');
      case 'F':
        return all('%Y-%m-%d');
      case 'g':
        return pad(isoWeek(y, mo, d)[0] % 100);
      case 'G':
        return String(isoWeek(y, mo, d)[0]);
      case 'H':
        return pad(h);
      case 'I':
        return pad(h12);
      case 'j':
        return pad(yday + 1, 3);
      case 'k':
        return pad(h, 2, ' ');
      case 'l':
        return pad(h12, 2, ' ');
      case 'm':
        return pad(mo + 1);
      case 'M':
        return pad(mi);
      case 'n':
        return '\n';
      case 'p':
        return h < 12 ? 'AM' : 'PM';
      case 'r':
        return all('%I:%M:%S %p');
      case 'R':
        return all('%H:%M');
      case 's':
        return String(toSeconds(b) - zone.offset * 60);
      case 'S':
        return pad(s);
      case 't':
        return '\t';
      case 'T':
      case 'X':
        return all('%H:%M:%S');
      case 'u':
        return String(wday || 7);
      case 'U':
        return pad(Math.floor((yday + 7 - wday) / 7));
      case 'V':
        return pad(isoWeek(y, mo, d)[1]);
      case 'w':
        return String(wday);
      case 'W':
        return pad(Math.floor((yday + 7 - ((wday + 6) % 7)) / 7));
      case 'y':
        return pad(((y % 100) + 100) % 100);
      case 'Y':
        return String(y);
      case 'z': {
        const m = Math.abs(zone.offset);
        return `${zone.offset < 0 ? '-' : '+'}${pad(Math.floor(m / 60))}${pad(m % 60)}`;
      }
      case 'Z':
        return zone.name;
      case '%':
        return '%';
    }
    return `%${c}`;
  };
  const all = (f: string): string => f.replace(/%([\s\S])/g, (_m, c: string) => one(c));
  return all(format);
}

/** The zone of this computer at a time, for strflocaltime. */
export function localZone(seconds: number): { name: string; offset: number } {
  const t = new Date(seconds * 1000);
  const name = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(t).find((p) => p.type === 'timeZoneName')?.value;
  return { name: name ?? '', offset: -t.getTimezoneOffset() };
}

/** Reads `text` with a strptime format; null when it does not match. */
export function strptime(text: string, format: string): Broken | null {
  let i = 0;
  let [y, mo, d, h, mi, s] = [1900, 0, 0, 0, 0, 0];
  let pm: boolean | null = null;
  let yday: number | null = null;
  let epoch: number | null = null;
  const number = (max: number, lo: number, hi: number): number | null => {
    while (text[i] === ' ') i++;
    const m = new RegExp(`^\\d{1,${max}}`).exec(text.slice(i, i + max));
    if (!m || Number(m[0]) < lo || Number(m[0]) > hi) return null;
    i += m[0].length;
    return Number(m[0]);
  };
  const name = (names: string[]): number => {
    const rest = text.slice(i).toLowerCase();
    const k = names.findIndex((n) => rest.startsWith(n.slice(0, 3).toLowerCase()));
    if (k >= 0) i += rest.startsWith(names[k].toLowerCase()) ? names[k].length : 3;
    return k;
  };
  const read = (f: string): boolean => {
    for (let k = 0; k < f.length; k++) {
      if (/\s/.test(f[k])) {
        while (/\s/.test(text[i] ?? '')) i++;
        continue;
      }
      if (f[k] !== '%') {
        if (text[i++] !== f[k]) return false;
        continue;
      }
      let v: number | null = 0;
      switch (f[++k]) {
        case 'Y':
          v = number(4, 0, 9999);
          if (v !== null) y = v;
          break;
        case 'y':
          v = number(2, 0, 99);
          if (v !== null) y = v < 69 ? 2000 + v : 1900 + v;
          break;
        case 'm':
          v = number(2, 1, 12);
          if (v !== null) mo = v - 1;
          break;
        case 'b':
        case 'B':
        case 'h':
          mo = name(MONTHS);
          if (mo < 0) return false;
          break;
        case 'a':
        case 'A':
          if (name(DAYS) < 0) return false;
          break;
        case 'd':
        case 'e':
          v = number(2, 1, 31);
          if (v !== null) d = v;
          break;
        case 'j':
          yday = v = number(3, 1, 366);
          break;
        case 'H':
        case 'k':
          v = number(2, 0, 23);
          if (v !== null) h = v;
          break;
        case 'I':
        case 'l':
          v = number(2, 1, 12);
          if (v !== null) h = v % 12;
          pm ??= false;
          break;
        case 'M':
          v = number(2, 0, 59);
          if (v !== null) mi = v;
          break;
        case 'S':
          v = number(2, 0, 61);
          if (v !== null) s = v;
          break;
        case 'p': {
          const m = /^[ap]m/i.exec(text.slice(i));
          if (!m) return false;
          pm = m[0][0].toLowerCase() === 'p';
          i += 2;
          break;
        }
        case 's':
          epoch = v = number(12, 0, Number.MAX_SAFE_INTEGER);
          break;
        case 'z':
        case 'Z': {
          // Read past it: jq has no field for the zone.
          const m = /^(?:[+-]\d\d:?\d\d|[A-Za-z]+)/.exec(text.slice(i));
          if (!m) return false;
          i += m[0].length;
          break;
        }
        case 'T':
          if (!read('%H:%M:%S')) return false;
          break;
        case 'R':
          if (!read('%H:%M')) return false;
          break;
        case 'D':
          if (!read('%m/%d/%y')) return false;
          break;
        case 'F':
          if (!read('%Y-%m-%d')) return false;
          break;
        case 'c':
          if (!read('%a %b %e %H:%M:%S %Y')) return false;
          break;
        case 'n':
        case 't':
          while (/\s/.test(text[i] ?? '')) i++;
          break;
        case '%':
          if (text[i++] !== '%') return false;
          break;
        default:
          return false;
      }
      if (v === null) return false;
    }
    return true;
  };
  if (!read(format) || i !== text.length) return null;
  if (epoch !== null) return breakDown(epoch);
  if (pm) h += 12;
  if (yday !== null) {
    const at = new Date(utc(y, 0, yday));
    [mo, d] = [at.getUTCMonth(), at.getUTCDate()];
  }
  return [y, mo, d, h, mi, s, new Date(utc(y, mo, d)).getUTCDay(), dayOfYear(y, mo, d)];
}
