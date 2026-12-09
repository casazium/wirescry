/** Text with each character a person doesn't see shown as a mark naming it (see hidden-text.ts). */
import { hiddenParts, plainMarked } from './hidden-text';

/**
 * Marks drawn as their own element in one text, at most: a stream can send thousands of hidden
 * characters, and an element for each would slow the window. Past this, the rest of the text names
 * them in plain text, as [U+200B], which costs no more than the text itself.
 */
export const MAX_MARKS = 100;

/** `text`, with each hidden character as a mark naming it. */
export function Marked({ text }: { text: string }): React.JSX.Element {
  const parts = hiddenParts(text);
  if (parts.every((part) => 'text' in part)) return <>{text}</>;
  const shown: React.ReactNode[] = [];
  let marks = 0;
  for (const [i, part] of parts.entries()) {
    if ('text' in part) {
      shown.push(part.text);
      continue;
    }
    if (marks === MAX_MARKS) {
      shown.push(plainMarked(text.slice(part.at)));
      break;
    }
    marks++;
    shown.push(
      <span key={i} className="hidden-char" title={`A character you can't see: ${part.hidden}`}>
        {part.hidden}
      </span>,
    );
  }
  return <>{shown}</>;
}
