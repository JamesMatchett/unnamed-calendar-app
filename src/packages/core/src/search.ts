/**
 * Finding things by typing. Architecture.md §3.5, decision 59.
 *
 * Two searches, each behind the same icon on its own tab. On Agenda it looks
 * through events, by what they are called or where they are. On Calendars it
 * looks for a calendar, and it tries the ways somebody remembers one in the
 * order they are likely to: what it was called, who was in it, when it was.
 * Events inside calendars come last there, as events, for the search that was
 * really about one of those.
 *
 * It all runs over what the phone already holds. Every calendar a person is in
 * is on their phone in full, so there is nothing the server could find that
 * this cannot, and it works with no signal.
 *
 * The matching lives here rather than in SQL so that it is tested, and so the
 * website can use the same rules when it has something to search.
 */

/** Lower case, without accents: "cafe" finds "Café", and so does "CAFÉ". */
const fold = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();

/** What was typed, as the words that all have to be found. */
export const searchWords = (query: string): string[] =>
  fold(query)
    .split(/\s+/)
    .filter((word) => word !== "");

/**
 * Every word, somewhere in these texts.
 *
 * Words rather than the phrase, so "roundhouse gig" finds "Gig at the
 * Roundhouse", and across the texts together, so a word from the name and a
 * word from the place still find the event that has both.
 */
function found(words: readonly string[], texts: readonly (string | null)[]): boolean {
  const haystack = fold(texts.filter((text) => text !== null).join("\n"));
  return words.every((word) => haystack.includes(word));
}

export interface SearchableEvent {
  readonly title: string;
  readonly locationName: string | null;
}

/**
 * The events that match, by name or by place, in the order they came.
 *
 * The order is left alone on purpose: the caller hands them over in date
 * order, and a list of events reads best in the order they happen.
 */
export function searchEvents<T>(
  events: readonly T[],
  query: string,
  read: (event: T) => SearchableEvent,
): T[] {
  const words = searchWords(query);
  if (words.length === 0) return [];
  return events.filter((event) => {
    const { title, locationName } = read(event);
    return found(words, [title, locationName]);
  });
}

// --- a date, as somebody types one --------------------------------------------

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/**
 * A day or a month read out of a search.
 *
 * Not the event form's parser. That one guesses forwards, because a new event
 * is in the future: "12 Oct" typed in December means next October. A search is
 * as often for something that has happened, so a date with no year here means
 * that date in ANY year, and the calendars decide which.
 */
export interface SearchDate {
  /** 1 to 12. */
  readonly month: number;
  /** Absent when only a month was typed. */
  readonly day?: number;
  /** Absent when none was typed. */
  readonly year?: number;
}

/** The month a word names, 1 to 12: "oct", "october". At least three letters. */
function monthOf(word: string): number | null {
  if (word.length < 3) return null;
  const index = MONTHS.findIndex((name) => name.startsWith(word));
  return index < 0 ? null : index + 1;
}

/**
 * Reads the whole of what was typed as a date, or says it is not one.
 *
 * The whole of it: "October" is a month, "October half term" is a name with a
 * month in it, and guessing a date out of the second would list every October
 * calendar under a search for one. `today` is a YYYY-MM-DD, for the two words
 * that depend on it.
 */
export function searchDate(query: string, today: string): SearchDate | null {
  const text = fold(query).trim().replace(/\s+/g, " ");

  if (text === "today" || text === "tomorrow") {
    const at = new Date(`${today}T12:00:00.000Z`);
    if (text === "tomorrow") at.setUTCDate(at.getUTCDate() + 1);
    return { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() };
  }

  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (iso) return checked({ year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) });

  // "12 oct", "12th october 2026", "oct 12", "october", "oct 2026".
  const dayFirst = /^(\d{1,2})(?:st|nd|rd|th)? ([a-z]+)(?: (\d{4}))?$/.exec(text);
  const monthFirst = /^([a-z]+)(?: (\d{1,2})(?:st|nd|rd|th)?)?(?:,? (\d{4}))?$/.exec(text);
  const parts = dayFirst
    ? { day: dayFirst[1], word: dayFirst[2], year: dayFirst[3] }
    : monthFirst
      ? { day: monthFirst[2], word: monthFirst[1], year: monthFirst[3] }
      : null;
  if (parts === null) return null;

  const month = monthOf(parts.word ?? "");
  if (month === null) return null;
  return checked({
    month,
    ...(parts.day === undefined ? {} : { day: Number(parts.day) }),
    ...(parts.year === undefined ? {} : { year: Number(parts.year) }),
  });
}

/** Nothing that is not on a calendar: no month 13, no 31 June. */
function checked(date: SearchDate): SearchDate | null {
  if (date.month < 1 || date.month > 12) return null;
  if (date.day === undefined) return date;
  // A leap year when none was typed, so 29 February can be searched for.
  const days = new Date(Date.UTC(date.year ?? 2024, date.month, 0)).getUTCDate();
  return date.day >= 1 && date.day <= days ? date : null;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/**
 * Whether a run of days, first to last as YYYY-MM-DD, has the date in it.
 *
 * With no year typed, each year the run touches is tried, so "October" finds
 * the trip last October and the one booked for next.
 */
export function spanHasDate(first: string, last: string, date: SearchDate): boolean {
  if (first > last) return false;
  const from = date.year ?? Number(first.slice(0, 4));
  const to = date.year ?? Number(last.slice(0, 4));

  for (let year = from; year <= to; year += 1) {
    const month = `${String(year).padStart(4, "0")}-${pad(date.month)}`;
    const start = `${month}-${pad(date.day ?? 1)}`;
    const end =
      date.day === undefined
        ? `${month}-${pad(new Date(Date.UTC(year, date.month, 0)).getUTCDate())}`
        : start;
    if (start <= last && end >= first) return true;
  }
  return false;
}

// --- calendars ----------------------------------------------------------------

export interface SearchableCalendar {
  readonly name: string;
  /** YYYY-MM-DD, for a calendar that has dates. */
  readonly startDate: string | null;
  readonly endDate: string | null;
  /** Everybody else in it, by the name they are shown under. */
  readonly people: readonly string[];
}

/** Why a calendar was found, which is also where it comes in the list. */
export type CalendarMatch<T> =
  | { readonly row: T; readonly by: "name" }
  /** `person` is the first of them that matched, to show beside it. */
  | { readonly row: T; readonly by: "person"; readonly person: string }
  | { readonly row: T; readonly by: "date" };

/**
 * The calendars that match: by name first, then by who is in them, then by
 * when they are.
 *
 * Each calendar once, under the strongest reason it has. Within a reason they
 * keep the order they came in. A calendar with no dates is never found by
 * date: it has none to be found by, and what happens in it on a day is an
 * event, which the caller looks for separately.
 */
export function searchCalendars<T>(
  calendars: readonly T[],
  query: string,
  today: string,
  read: (calendar: T) => SearchableCalendar,
): CalendarMatch<T>[] {
  const words = searchWords(query);
  if (words.length === 0) return [];
  const date = searchDate(query, today);

  const byName: CalendarMatch<T>[] = [];
  const byPerson: CalendarMatch<T>[] = [];
  const byDate: CalendarMatch<T>[] = [];

  for (const row of calendars) {
    const calendar = read(row);
    if (found(words, [calendar.name])) {
      byName.push({ row, by: "name" });
      continue;
    }
    // One person has to be the whole answer: "sam jones" is not found by a
    // calendar with a Sam and a different Jones in it.
    const person = calendar.people.find((name) => found(words, [name]));
    if (person !== undefined) {
      byPerson.push({ row, by: "person", person });
      continue;
    }
    if (
      date !== null &&
      calendar.startDate !== null &&
      calendar.endDate !== null &&
      spanHasDate(calendar.startDate, calendar.endDate, date)
    ) {
      byDate.push({ row, by: "date" });
    }
  }

  return [...byName, ...byPerson, ...byDate];
}
