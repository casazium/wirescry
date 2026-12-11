import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ExchangeSummary } from '../../shared/api';
import { cutWhole } from '../../shared/cut';
import { exchangeType } from '../../shared/exchange-type';
import { FAILURE_LABELS } from '../../shared/failure';
import {
  grpcClientSideStatus,
  GRPC_OK,
  grpcStatusLabel,
  grpcStatusName,
  isGrpcClientCancel,
  isGrpcError,
} from '../../shared/grpc';
import { formatBytes } from './bytes';
import { CHECKING, CHECKING_LABEL } from './secrets';
import { Marked } from './hidden-marks';
import { plainMarked } from './hidden-text';

const ROW_HEIGHT = 24;
/** Extra rows drawn above and below the visible ones, so fast scrolling doesn't show gaps. */
const OVERSCAN = 10;

/** True for a gRPC call that ended with a status other than OK: shown instead of HTTP's 200. */
function showsGrpcStatus(exchange: ExchangeSummary): boolean {
  return !exchange.failure && exchange.grpcStatus !== undefined && exchange.grpcStatus !== GRPC_OK;
}

function statusClass(exchange: ExchangeSummary): string {
  if (isGrpcClientCancel(exchange)) return 'status warn';
  if (exchange.grpcDeadlineExceeded && exchange.grpcStatus === undefined) return 'status error';
  if (exchange.failure) return 'status error';
  if (showsGrpcStatus(exchange)) return isGrpcError(exchange.grpcStatus) ? 'status error' : 'status warn';
  if (exchange.status === undefined) return 'status pending';
  if (exchange.status >= 500) return 'status error';
  if (exchange.status >= 400) return 'status warn';
  if (exchange.status >= 300) return 'status redirect';
  return 'status ok';
}

/** A response still arriving, unless it's from before the proxy restarted (it never will). */
function receiving(exchange: ExchangeSummary, stale: boolean): boolean {
  return exchange.responding === true && !stale;
}

function statusTitle(exchange: ExchangeSummary, stale: boolean): string | undefined {
  if (receiving(exchange, stale)) {
    return `${exchange.status} ${exchange.statusMessage ?? ''}`.trim() + ': still receiving the response';
  }
  if (exchange.responding && stale) {
    return (
      `${exchange.status} ${exchange.statusMessage ?? ''}`.trim() +
      ': the response never finished, as the proxy restarted'
    );
  }
  if (isGrpcClientCancel(exchange)) return 'The client canceled the call.';
  if (exchange.failure) return exchange.failure.message;
  if (showsGrpcStatus(exchange)) {
    const name = grpcStatusName(exchange.grpcStatus!);
    return `gRPC ${name} (${exchange.grpcStatus})${exchange.grpcMessage ? `: ${exchange.grpcMessage}` : ''}`;
  }
  return exchange.statusMessage;
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return '';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

interface Props {
  rows: ExchangeSummary[];
  /** A row as shown (View › Hide Secrets masks it): asked only for the rows in view. */
  shown?(row: ExchangeSummary): ExchangeSummary;
  /** Requests from before the backend restarted: shown dimmed, details gone. */
  staleIds: ReadonlySet<string>;
  selectedId: string | undefined;
  onSelect(id: string | undefined): void;
  onKeyDown(event: React.KeyboardEvent): void;
  /** Right-click on a row, for its menu. */
  onContextMenu(exchange: ExchangeSummary): void;
  empty: React.ReactNode;
}

/** A device's name as a badge: short enough to leave the path in view. */
function deviceBadge(label: string): string {
  // Between whole characters, so an emoji or a flag isn't cut in half.
  return [...label].length > 16 ? `${cutWhole(label, 15).trimEnd()}…` : label;
}

/** A field's text, or "Checking…" said as what it is. */
function Field({ text }: { text: string }): React.JSX.Element {
  if (text !== CHECKING) return <Marked text={text} />;
  return (
    <span className="checking">
      <span aria-hidden="true">{CHECKING}</span>
      <span className="visually-hidden">{CHECKING_LABEL}</span>
    </span>
  );
}

/** Plugin badges shown on one row. */
const MAX_BADGES = 3;

/** The traffic list. Only rows in view are in the DOM, so it stays fast with thousands of rows. */
export function TrafficList({
  rows,
  shown,
  staleIds,
  selectedId,
  onSelect,
  onKeyDown,
  onContextMenu,
  empty,
}: Props): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(0);
  // Follow new traffic while scrolled to the bottom.
  const atBottom = useRef(true);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setHeight(el.clientHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && atBottom.current && !selectedId) el.scrollTop = el.scrollHeight;
  }, [rows.length, selectedId]);

  // Keep the selected row in view, e.g. when moving with the arrow keys.
  const selectedIndex = selectedId ? rows.findIndex((r) => r.id === selectedId) : -1;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || selectedIndex < 0) return;
    const top = selectedIndex * ROW_HEIGHT;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_HEIGHT > el.scrollTop + el.clientHeight)
      el.scrollTop = top + ROW_HEIGHT - el.clientHeight;
  }, [selectedIndex]);

  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN);
  const visible = rows.slice(first, last);

  return (
    <div className="traffic" role="grid" aria-rowcount={rows.length + 1}>
      <div className="row header" role="row" aria-rowindex={1}>
        <span role="columnheader">Method</span>
        <span role="columnheader">Status</span>
        <span role="columnheader" className="col-type">
          Type
        </span>
        <span role="columnheader" className="col-host">
          Host
        </span>
        <span role="columnheader">Path</span>
        <span role="columnheader" className="num col-size">
          Size
        </span>
        <span role="columnheader" className="num">
          Time
        </span>
      </div>
      <div
        className="traffic-scroll"
        ref={scrollRef}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onScroll={(e) => {
          const el = e.currentTarget;
          setScrollTop(el.scrollTop);
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < ROW_HEIGHT * 2;
        }}
      >
        <div style={{ height: rows.length * ROW_HEIGHT, position: 'relative' }}>
          {visible.map((row, i) => {
            const index = first + i;
            // Masked here, for the rows in view only; memoized by the caller.
            const e = shown ? shown(row) : row;
            return (
              <div
                key={e.id}
                role="row"
                aria-rowindex={index + 2}
                aria-selected={e.id === selectedId}
                data-testid="exchange-row"
                className={`row ${index % 2 ? 'odd' : ''} ${e.id === selectedId ? 'selected' : ''} ${staleIds.has(e.id) ? 'stale' : ''}`}
                title={
                  staleIds.has(e.id)
                    ? 'From before the proxy restarted: only this summary is left'
                    : undefined
                }
                style={{ transform: `translateY(${index * ROW_HEIGHT}px)` }}
                onClick={() => onSelect(e.id === selectedId ? undefined : e.id)}
                onContextMenu={(event) => {
                  // The row's own menu, instead of the window's: for the row as captured.
                  event.preventDefault();
                  onContextMenu(row);
                }}
              >
                <span role="cell" className="method">
                  <Field text={e.method} />
                </span>
                <span
                  role="cell"
                  className={`${statusClass(e)}${receiving(e, staleIds.has(e.id)) ? ' receiving' : ''}`}
                  title={plainMarked(statusTitle(e, staleIds.has(e.id)))}
                >
                  {grpcClientSideStatus(e) !== undefined
                    ? grpcStatusLabel(grpcClientSideStatus(e)!)
                    : e.failure
                      ? FAILURE_LABELS[e.failure.kind]
                      : showsGrpcStatus(e)
                        ? grpcStatusLabel(e.grpcStatus!)
                        : (e.status ?? '…')}
                  {receiving(e, staleIds.has(e.id)) && <span className="visually-hidden"> (receiving)</span>}
                </span>
                <span role="cell" className="muted col-type" title={plainMarked(e.contentType)}>
                  {/* A kind, from the row as captured: it says nothing secret. */}
                  {row.status !== undefined && !row.failure ? exchangeType(row) : ''}
                </span>
                <span role="cell" className="col-host" title={plainMarked(e.host)}>
                  <Field text={e.host} />
                </span>
                <span role="cell" className="path" title={plainMarked(e.url)}>
                  {e.imported && (
                    <span className="rule-badge imported-badge" title="Loaded from a HAR file">
                      HAR
                    </span>
                  )}
                  {e.composed && (
                    <span className="rule-badge imported-badge" title="Sent from the Compose tab">
                      Sent
                    </span>
                  )}
                  {e.source && (
                    <span className="rule-badge device-badge" title={`From ${e.source.label}`}>
                      <span className="visually-hidden">From {e.source.label}</span>
                      <span aria-hidden="true">{deviceBadge(e.source.label)}</span>
                    </span>
                  )}
                  {/* At most a few, so the path stays visible; each says what it means. */}
                  {e.annotations?.slice(0, MAX_BADGES).map((a) => (
                    <span key={a.plugin} className={`rule-badge plugin-badge tone-${a.tone}`} title={a.title}>
                      <Field text={a.label} />
                      {a.title && (
                        <span className="visually-hidden">
                          : {a.title}
                          {/[.!?]$/.test(a.title) ? '' : '.'}
                        </span>
                      )}
                    </span>
                  ))}
                  {e.handledBy && (
                    <span className="rule-badge" title={`Handled by the rule "${e.handledBy.label}"`}>
                      Rule
                    </span>
                  )}
                  <Field text={e.path} />
                  {staleIds.has(e.id) && (
                    <span className="visually-hidden"> (from before the proxy restarted)</span>
                  )}
                </span>
                <span role="cell" className="num col-size">
                  {e.responseSize !== undefined
                    ? formatBytes(e.responseSize)
                    : receiving(e, staleIds.has(e.id)) && e.responseReceived !== undefined
                      ? formatBytes(e.responseReceived)
                      : ''}
                </span>
                <span role="cell" className="num">
                  {formatDuration(e.durationMs)}
                </span>
              </div>
            );
          })}
        </div>
        {rows.length === 0 && <div className="empty">{empty}</div>}
      </div>
    </div>
  );
}
