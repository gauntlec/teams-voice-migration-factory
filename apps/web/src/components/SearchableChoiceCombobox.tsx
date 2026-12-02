import { useEffect, useMemo, useState } from 'react';
import { Combobox, Option } from '@fluentui/react-components';
import { exactChoiceByDigits, filterChoicesByTyped } from '../lib/numberSearch';

type Choice = { value: string; label: string };

/** How many matching choices are drawn at once; the rest are kept and found by typing more. */
const SHOWN = 100;
const MORE = '__more';

/**
 * A picker that can be typed or pasted into, for long lists of phone numbers (a site range can hold hundreds). What is typed
 * filters the list by its digits (see lib/numberSearch.ts), so any format of a number finds it; a whole number typed or pasted
 * is selected straight away, and Enter or leaving the box selects the one match left. At most SHOWN matches are drawn, with a
 * hint to type more; every choice stays loaded. `value` '' is no choice (the "— none —" entry).
 */
export function SearchableChoiceCombobox({
  choices,
  value,
  disabled,
  onChange,
}: {
  choices: Choice[];
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  // null while nothing is being typed: the box then shows the chosen label
  const [query, setQuery] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => setQuery(null), [value]);

  const selectedLabel = choices.find((c) => c.value === value)?.label ?? '';
  const matches = useMemo(() => (query ? filterChoicesByTyped(choices, query) : choices), [choices, query]);
  const shown = matches.slice(0, SHOWN);
  const more = matches.length - shown.length;

  const choose = (v: string) => {
    setQuery(null);
    if (v !== value) onChange(v);
  };
  /** When what was typed leaves one match, that is the number meant. */
  const settle = () => {
    if (query === null) return;
    if (query.trim() && matches.length === 1) choose(matches[0]!.value);
    else setQuery(null);
  };

  return (
    <Combobox
      freeform
      disabled={disabled}
      placeholder="Type or paste a number…"
      open={open}
      onOpenChange={(_, d) => setOpen(d.open)}
      value={query ?? selectedLabel}
      selectedOptions={value ? [value] : []}
      onChange={(e) => {
        const typed = e.target.value;
        const exact = exactChoiceByDigits(choices, typed);
        if (exact) {
          choose(exact.value);
          setOpen(false);
          return;
        }
        setQuery(typed);
        setOpen(true);
      }}
      // Typing that stops matching the chosen label makes the box clear its selection (optionValue undefined): ignored here,
      // so the saved number only changes when another is chosen, or "— none —" is.
      onOptionSelect={(_, d) => {
        if (d.optionValue === undefined || d.optionValue === MORE) return;
        choose(d.optionValue);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && query !== null && matches.length === 1) {
          e.preventDefault();
          choose(matches[0]!.value);
          setOpen(false);
        }
      }}
      onBlur={settle}
    >
      {!query && (
        <Option value="" text="— none —">
          — none —
        </Option>
      )}
      {shown.map((c) => (
        <Option key={c.value} value={c.value} text={c.label}>
          {c.label}
        </Option>
      ))}
      {matches.length === 0 && (
        <Option value={MORE} text="" disabled>
          No number matches - check the digits
        </Option>
      )}
      {more > 0 && (
        <Option value={MORE} text="" disabled>
          {`${more} more - type more of the number to narrow the list`}
        </Option>
      )}
    </Combobox>
  );
}
