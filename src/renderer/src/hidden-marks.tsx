/** Text with each character a person doesn't see shown as a mark naming it (see hidden-text.ts). */
import { codePointName, INVISIBLE_ALL } from './hidden-text';

/** `text`, with each hidden character as a mark naming it. */
export function Marked({ text }: { text: string }): React.JSX.Element {
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INVISIBLE_ALL)) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    const name = codePointName(match[0]);
    parts.push(
      <span key={match.index} className="hidden-char" title={`A character you can't see: ${name}`}>
        {name}
      </span>,
    );
    last = match.index + match[0].length;
  }
  if (parts.length === 0) return <>{text}</>;
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}
