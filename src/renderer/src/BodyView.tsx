import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { BodyContent, FormattedBody } from '../../shared/api';
import { exchangeType } from '../../shared/exchange-type';
import { base64ToBytes, bytesToText, formatBytes, hexDump, looksLikeText } from './bytes';
import { fieldsText, formFields, type FormField } from '../../shared/form-fields';
import { KnownSecrets, maskMessage, SecretsHidden } from './secrets';
import { Marked } from './hidden-marks';

type Kind = 'json' | 'image' | 'code' | 'form' | 'text' | 'binary';
type Mode = 'formatted' | 'text' | 'hex';

function kindOf(contentType: string | undefined, text: string | undefined): Kind {
  const mediaType = contentType?.split(';')[0]?.trim().toLowerCase();
  const type = exchangeType({ contentType: mediaType, path: '' });
  if (type === 'image') return 'image';
  if (text === undefined) return 'binary';
  // Some clients send JSON or XML labeled as a form: shown as what it is, not as one mangled field.
  if (mediaType === 'application/x-www-form-urlencoded')
    return /^\s*[[{]/.test(text) ? 'json' : /^\s*</.test(text) ? 'text' : 'form';
  if (type === 'json') return 'json';
  if (type === 'html' || type === 'xml' || type === 'js' || type === 'css') return 'code';
  return 'text';
}

function prettyJson(text: string): string | undefined {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return undefined;
  }
}

/** Rows shown at most: a form of many thousands would hold up the window. Copy copies all. */
const MAX_FIELD_ROWS = 1000;

function FormFields({ fields }: { fields: FormField[] }): React.JSX.Element {
  if (fields.length === 0) return <p className="muted">No fields.</p>;
  const hidden = fields.length - MAX_FIELD_ROWS;
  return (
    <div className="form-fields">
      {fields.some((field) => field.asWritten) && (
        <p className="note">Some fields aren&apos;t UTF-8, so they&apos;re shown as written.</p>
      )}
      <table className="headers" aria-label="Form fields">
        <tbody>
          {fields.slice(0, MAX_FIELD_ROWS).map(({ name, value }, i) => (
            <tr key={i}>
              <th scope="row">
                <Marked text={name} />
              </th>
              <td>
                <Marked text={value} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {hidden > 0 && (
        <p className="muted">
          And {hidden.toLocaleString()} more {hidden === 1 ? 'field' : 'fields'}. Copy copies them all.
        </p>
      )}
    </div>
  );
}

/** Asks the backend to pretty-print the body once the Formatted view is shown. */
function FormattedCode({
  format,
  text,
  onFormatted,
}: {
  format: () => Promise<FormattedBody>;
  text: string;
  /** Called with the formatted text, so Copy can copy what's shown. */
  onFormatted(text: string | undefined): void;
}): React.JSX.Element {
  const [result, setResult] = useState<FormattedBody & { failed?: true }>();
  const hideSecrets = useContext(SecretsHidden);
  const masking = useContext(KnownSecrets);
  useEffect(() => {
    let active = true;
    format().then(
      (value) => {
        if (!active) return;
        setResult(value);
        onFormatted(value.ok ? value.text : undefined);
      },
      // Masked when shown, with the values known then.
      (error: Error) => active && setResult({ ok: false, reason: error.message, failed: true }),
    );
    return () => {
      active = false;
    };
  }, [format, onFormatted, hideSecrets]);

  if (!result) return <p className="muted">Formatting…</p>;
  if (!result.ok) {
    // A failed call's error could quote something; the backend's own reasons are its words.
    const reason = result.failed && hideSecrets ? maskMessage(result.reason, masking) : result.reason;
    return (
      <>
        <p className="note">Not formatted: {reason}</p>
        <pre className="code">{text}</pre>
      </>
    );
  }
  return (
    <pre className="code" data-language={result.language}>
      {result.text}
    </pre>
  );
}

/** Shows a body formatted for its type, as text, or as hex, with Copy and Save. */
export function BodyView({
  content,
  held,
  noun = 'body',
  format,
  onSave,
}: {
  content: BodyContent;
  /** What it is, for the note when `held` is `left`. */
  noun?: 'body' | 'message';
  /**
   * With Hide Secrets on: held back, as it may show a value learned since it was masked
   * (`checking`), one Wirescry couldn't hide in it (`left`), or because it couldn't be checked again
   * (`unchecked`). The chosen view is kept for after.
   */
  held?: 'checking' | 'left' | 'unchecked';
  format: () => Promise<FormattedBody>;
  /** Saves the whole body to a file; resolves with what to tell the user. Absent when it can't be saved. */
  onSave?: () => Promise<string | undefined>;
}): React.JSX.Element {
  const [status, setStatus] = useState<string>();
  // Code the backend formatted, with the body it was formatted from: Copy uses it only for that
  // body, so an answer for one masked before more values were known can't be copied.
  const [formatted, setFormatted] = useState<{ from: BodyContent; text: string | undefined }>();
  const formattedCode = formatted?.from === content ? formatted.text : undefined;
  const onFormatted = useCallback(
    (text: string | undefined) => setFormatted({ from: content, text }),
    [content],
  );
  // A new body (masked again with more values) is formatted afresh.
  const [formattedFor, setFormattedFor] = useState(content);
  const [formatting, setFormatting] = useState(0);
  if (formattedFor !== content) {
    setFormattedFor(content);
    setFormatting((n) => n + 1);
  }
  const say = (text: string | undefined): void => {
    setStatus(text);
    if (text) setTimeout(() => setStatus((current) => (current === text ? undefined : current)), 4000);
  };
  const bytes = useMemo(() => base64ToBytes(content.base64), [content.base64]);
  // With Hide Secrets on, the backend masked it: its text has secrets replaced (and a BOM kept, for
  // offsets), its bytes have them overwritten.
  const masked = content.masked;
  const hidden = masked && 'hidden' in masked ? masked.hidden : undefined;
  const ranges = masked && !('hidden' in masked) ? masked.ranges : undefined;
  const text = useMemo(() => {
    if (!masked) return bytesToText(bytes);
    if ('hidden' in masked || masked.text === undefined) return undefined;
    return looksLikeText(masked.text.replace(/^\uFEFF/, ''));
  }, [bytes, masked]);
  const kind = kindOf(content.contentType, text);
  const pretty = useMemo(() => (kind === 'json' && text ? prettyJson(text) : undefined), [kind, text]);
  const fields = useMemo(
    () => (kind === 'form' && text !== undefined ? formFields(text) : undefined),
    [kind, text],
  );
  const imageUrl = useMemo(() => {
    if (kind !== 'image') return undefined;
    const type = (content.contentType ?? 'image/png').split(';')[0]!.trim();
    return `data:${type};base64,${content.base64}`;
  }, [kind, content]);
  // The image's size in pixels, once it has loaded, for the image it was read from.
  const [pixels, setPixels] = useState<{ url: string; width: number; height: number }>();
  const imageSize = pixels && pixels.url === imageUrl ? pixels : undefined;
  // The parent passes a new function on each render; keep the first so formatting runs once.
  const [formatOnce] = useState(() => format);

  const modes: Mode[] = [];
  if (pretty !== undefined || imageUrl || kind === 'code' || fields) modes.push('formatted');
  if (text !== undefined) modes.push('text');
  modes.push('hex');
  const [chosen, setMode] = useState<Mode>();
  const mode = chosen && modes.includes(chosen) ? chosen : modes[0]!;

  // What Copy puts on the clipboard: what's shown, as text (the hex dump is made on click).
  const canCopy = mode === 'hex' || (text !== undefined && !(mode === 'formatted' && imageUrl !== undefined));
  const copy = async (): Promise<void> => {
    const copyText =
      mode === 'hex'
        ? hexDump(bytes, undefined, ranges)
        : mode === 'formatted'
          ? fields
            ? fieldsText(fields)
            : (pretty ?? (kind === 'code' ? (formattedCode ?? text) : text))
          : text;
    if (copyText === undefined) return;
    try {
      await navigator.clipboard.writeText(copyText);
      say(content.truncated ? `Copied the first ${formatBytes(bytes.length)}` : 'Copied');
    } catch {
      say('Copy failed');
    }
  };
  const save = async (): Promise<void> => {
    if (!onSave) return;
    try {
      say(await onSave());
    } catch (error) {
      say(`Couldn't save: ${(error as Error).message}`);
    }
  };

  let decoded = '';
  if (content.encoding && content.decodedSize !== undefined) {
    decoded = ` ${content.encoding}, ${formatBytes(content.decodedSize)} decoded`;
  } else if (content.encoding && !content.decodeError) {
    decoded = ` ${content.encoding}`;
  }

  if (hidden !== undefined) {
    return (
      <div className="body-view">
        <div className="body-meta">
          <span className="body-type">{content.contentType ?? 'No content type'}</span>
          <span className="body-size">{formatBytes(content.size)}</span>
          <span className="spacer" />
          {status && (
            <span className="muted" role="status">
              {status}
            </span>
          )}
          {onSave && (
            <button type="button" className="secondary small" onClick={() => void save()}>
              Save…
            </button>
          )}
        </div>
        <p className="note">{hidden} Turn off View › Hide Secrets to see it.</p>
      </div>
    );
  }

  if (held) {
    return (
      <div className="body-view">
        <div className="body-meta">
          <span className="body-type">{content.contentType ?? 'No content type'}</span>
          <span className="body-size">{formatBytes(content.size)}</span>
          <span className="spacer" />
          {status && (
            <span className="muted" role="status">
              {status}
            </span>
          )}
          <button type="button" className="secondary small" disabled>
            Copy
          </button>
          {onSave && (
            <button type="button" className="secondary small" onClick={() => void save()}>
              Save…
            </button>
          )}
        </div>
        {held === 'left' ? (
          <p className="note">
            This {noun} holds a value Wirescry knows but couldn’t hide in it. Turn off View › Hide Secrets to
            see it.
          </p>
        ) : held === 'unchecked' ? (
          <p className="note">Couldn’t check this {noun} for secrets.</p>
        ) : (
          <p className="muted">Hiding secrets…</p>
        )}
      </div>
    );
  }

  return (
    <div className="body-view">
      <div className="body-meta">
        <span className="body-type">{content.contentType ?? 'No content type'}</span>
        <span className="body-size">
          {formatBytes(content.size)}
          {decoded}
        </span>
        {imageSize && (
          <span className="body-size">
            {imageSize.width} × {imageSize.height} px
          </span>
        )}
        <span className="spacer" />
        {status && (
          <span className="muted" role="status">
            {status}
          </span>
        )}
        <button type="button" className="secondary small" disabled={!canCopy} onClick={() => void copy()}>
          Copy
        </button>
        {onSave && (
          <button type="button" className="secondary small" onClick={() => void save()}>
            Save…
          </button>
        )}
        {modes.length > 1 &&
          modes.map((m) => (
            <button
              key={m}
              type="button"
              className={`tab ${m === mode ? 'active' : ''}`}
              aria-pressed={m === mode}
              onClick={() => setMode(m)}
            >
              {m === 'formatted'
                ? kind === 'image'
                  ? 'Image'
                  : kind === 'form'
                    ? 'Fields'
                    : 'Formatted'
                : m === 'text'
                  ? 'Text'
                  : 'Hex'}
            </button>
          ))}
      </div>
      {content.decodeError && <div className="note error">{content.decodeError}</div>}
      {content.truncated && <div className="note">Showing the first {formatBytes(bytes.length)}.</div>}
      {masked && 'binary' in masked && <div className="note">Binary bodies aren’t checked for secrets.</div>}
      {masked && 'full' in masked && (
        <div className="note">
          Some values seen earlier may not be hidden: Wirescry’s list of them is full.
        </div>
      )}
      {mode === 'formatted' && imageUrl && (
        <img
          className="body-image"
          src={imageUrl}
          alt="Response body"
          onLoad={(e) => {
            const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
            // An SVG without a size of its own has none to show.
            // The image as loaded, not as last rendered: a late event can't size the next one.
            const url = e.currentTarget.getAttribute('src') ?? '';
            if (width > 0 && height > 0) setPixels({ url, width, height });
          }}
        />
      )}
      {mode === 'formatted' && pretty !== undefined && <pre className="code">{pretty}</pre>}
      {mode === 'formatted' && fields && <FormFields fields={fields} />}
      {mode === 'formatted' && kind === 'code' && text !== undefined && (
        <FormattedCode key={formatting} format={formatOnce} text={text} onFormatted={onFormatted} />
      )}
      {mode === 'text' && <pre className="code">{text}</pre>}
      {mode === 'hex' && <pre className="code hex">{hexDump(bytes, undefined, ranges)}</pre>}
    </div>
  );
}
