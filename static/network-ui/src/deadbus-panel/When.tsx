/** The time, with the date when it was not today. */
export function When({ at }: { at: string }) {
  const date = new Date(at);
  const today = date.toDateString() === new Date().toDateString();
  return (
    <time dateTime={at}>
      {date.toLocaleString(
        [],
        today ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' },
      )}
    </time>
  );
}
