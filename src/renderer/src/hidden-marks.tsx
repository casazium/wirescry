/** Text with each character a person doesn't see shown as a mark naming it (see hidden-text.ts). */
import { hiddenParts } from './hidden-text';

/** `text`, with each hidden character as a mark naming it. */
export function Marked({ text }: { text: string }): React.JSX.Element {
  const parts = hiddenParts(text);
  if (parts.every((part) => 'text' in part)) return <>{text}</>;
  return (
    <>
      {parts.map((part, i) =>
        'text' in part ? (
          part.text
        ) : (
          <span key={i} className="hidden-char" title={`A character you can't see: ${part.hidden}`}>
            {part.hidden}
          </span>
        ),
      )}
    </>
  );
}
