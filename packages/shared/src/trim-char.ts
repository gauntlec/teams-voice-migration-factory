/**
 * Trimming a repeated character without a regular expression. A pattern like `/\/+$/` slows down badly on a long run of the
 * character followed by something else (each start position re-scans the run), so text from outside goes through these instead.
 */

/** `value` without any run of `ch` at its end: trimCharEnd('https://idp.example.com//', '/') -> 'https://idp.example.com'. */
export function trimCharEnd(value: string, ch: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === ch) end--;
  return value.slice(0, end);
}

/** `value` without any run of `ch` at either end: trimChar('.reception.desk.', '.') -> 'reception.desk'. */
export function trimChar(value: string, ch: string): string {
  let start = 0;
  while (start < value.length && value[start] === ch) start++;
  return trimCharEnd(value.slice(start), ch);
}
