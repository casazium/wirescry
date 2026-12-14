import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { compileFilter, QUICK_FILTERS, type QuickFilter } from '../../shared/filter';
import { MAX_SEARCHED_MB } from '../../shared/query';
import type {
  ComposerRequest,
  ExchangeDetail,
  BodyContent,
  ExchangeSummary,
  RefusedConnections,
} from '../../shared/api';
import type { MenuChoice, MenuCommand } from '../../shared/ipc';
import { fetchCurlCommand } from './curl-command';
import { DetailPane, type DetailSection, type ExchangeActionButton } from './DetailPane';
import { FilterHelp } from './FilterHelp';
import { PluginErrorBoundary, PluginView } from './PluginView';
import { ComposerView } from './ComposerView';
import {
  canCancel,
  checkSendSize,
  forSending,
  runBeforeSend,
  sameDraft,
  draftFromExchange,
  runFromExchange,
  draftToRequest,
  EMPTY_DRAFT,
  requestToDraft,
  type ComposerDraft,
} from './composer-request';
import { uiPlugins } from '@wirescry/pro/ui';
import { PLUGIN_API_VERSION } from '../../plugin-api/version';
import { followingRequest } from './redirect';
import {
  KnownSecrets,
  maskSummary,
  readHideSecrets,
  SecretsHidden,
  staleSummary,
  writeHideSecrets,
  type Masking,
} from './secrets';
import { agentActive, ACTIVE_MS, MCP_SECTION_ID } from './mcp-config';
import { alreadyDismissed, REFUSED_HELP_URL, refusedSummary, refusedWhy } from './refused-text';
import { SetupPage } from './SetupPage';
import { loadDetailSize, saveDetailSize, useStacked } from './detail-size';
import { exportNotice, importNotice } from './har-notices';
import { Splitter } from './Splitter';
import { TrafficList } from './TrafficList';
import { useBackend } from './useBackend';
import { useUndoableClear } from './useUndoableClear';

// A UI plugin built for another API version is left out; its backend half reports why.
const compatiblePlugins = uiPlugins.filter((p) => p.apiVersion === PLUGIN_API_VERSION);
const pluginViews = compatiblePlugins.flatMap((plugin) =>
  plugin.views.map((v) => ({ key: `${plugin.name}:${v.id}`, plugin: plugin.name, view: v })),
);
const composerExtensions = compatiblePlugins.flatMap((plugin) =>
  plugin.composer ? [{ plugin: plugin.name, extension: plugin.composer }] : [],
);
const exchangeSections = compatiblePlugins.flatMap((plugin) =>
  (plugin.exchangeSections ?? []).map((section) => ({ plugin: plugin.name, section })),
);
const exchangeActions = compatiblePlugins.flatMap((plugin) =>
  (plugin.exchangeActions ?? []).map((action) => ({ plugin: plugin.name, action })),
);

export function App(): React.JSX.Element {
  // 'traffic', 'setup', or `${plugin}:${viewId}` for a plugin's view.
  const [view, setView] = useState<string>('traffic');
  const {
    backendState,
    connected,
    status,
    mcp,
    exchanges,
    paused,
    send,
    pluginApi,
    session,
    badges,
    previous,
    removeExchanges,
    restartNotice,
    dismissRestartNotice,
    detailMatch,
    setDetailQuery,
    masking,
    watchKnown,
  } = useBackend((key) => {
    if (pluginViews.some((p) => p.key === key)) setView(key);
  });
  const [message, setMessage] = useState<string>();
  /** The last HAR import or export, until dismissed. */
  const [notice, setNotice] = useState<string>();
  // The refusals dismissed: the bar comes back for a host not among them, or once they start over.
  const [refusedDismissed, setRefusedDismissed] = useState<RefusedConnections>();
  // What the proxy address says for a moment after a click: it was copied, or it wasn't.
  const [pillCopied, setPillCopied] = useState<'Copied' | 'Couldn’t copy'>();
  const [harBusy, setHarBusy] = useState(false);
  const [selectedBrowser, setSelectedBrowser] = useState<string>('');
  const [selectedId, setSelectedId] = useState<string>();
  // The Compose tab: what's being written, and the last request it sent.
  const [draft, setDraft] = useState<ComposerDraft>(EMPTY_DRAFT);
  const [draftNote, setDraftNote] = useState<string>();
  const [composedId, setComposedId] = useState<string>();
  // What was last sent or loaded, so Edit and resend only asks before replacing other edits.
  const [settledDraft, setSettledDraft] = useState<ComposerDraft>(EMPTY_DRAFT);
  // The request Edit and resend replaced, while Undo is offered.
  const [replacedDraft, setReplacedDraft] = useState<ComposerDraft>();
  // The latest draft, for code that runs after an await.
  const draftRef = useRef(draft);
  useEffect(() => {
    draftRef.current = draft;
  });
  // Sends that could no longer be cancelled (e.g. the backend restarted).
  const [uncancellable, setUncancellable] = useState<ReadonlySet<string>>(new Set());
  const [search, setSearch] = useState('');
  const [quickFilter, setQuickFilter] = useState<QuickFilter>('all');
  // View › Hide Secrets, remembered across restarts.
  const [hideSecrets, setHideSecrets] = useState(() => readHideSecrets());
  // The time, ticking while an agent counts as active, so its badge goes when the minute is up.
  const [now, setNow] = useState(() => Date.now());
  const lastCall = mcp?.activity[0]?.at;
  useEffect(() => {
    if (lastCall === undefined) return;
    const tick = (): void => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const left = lastCall + ACTIVE_MS - Date.now();
    const done = left > 0 ? setTimeout(tick, left + 50) : undefined;
    return () => {
      clearTimeout(first);
      clearTimeout(done);
    };
  }, [lastCall]);
  // The backend collects known values only while the switch is on.
  useEffect(() => watchKnown(hideSecrets), [hideSecrets, watchKnown]);
  const changeHideSecrets = (on: boolean): void => {
    writeHideSecrets(on);
    setHideSecrets(on);
  };
  const searchRef = useRef<HTMLInputElement>(null);
  const helpButtonRef = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);

  // The detail pane's size, remembered separately for side by side and stacked.
  const stacked = useStacked();
  const sizeKey = stacked ? 'wirescry.detailSize.stacked' : 'wirescry.detailSize.side';
  const [detailSizes, setDetailSizes] = useState<Record<string, number>>(() => ({
    'wirescry.detailSize.side': loadDetailSize('wirescry.detailSize.side'),
    'wirescry.detailSize.stacked': loadDetailSize('wirescry.detailSize.stacked'),
  }));
  const detailSize = detailSizes[sizeKey] ?? 0.5;
  const resizeDetail = (size: number): void => setDetailSizes((sizes) => ({ ...sizes, [sizeKey]: size }));

  // Typing stays responsive while a large list is re-filtered.
  const deferredSearch = useDeferredValue(search);
  const [showHelp, setShowHelp] = useState(false);
  // What was typed: its errors and hints show under the box.
  const compiled = useMemo(() => compileFilter(deferredSearch, quickFilter), [deferredSearch, quickFilter]);
  // Header terms are matched by the backend. A pause in typing first, then ask it.
  const needsDetail = compiled.needsDetail;
  useEffect(() => {
    if (!needsDetail) {
      setDetailQuery(undefined);
      return;
    }
    const timer = setTimeout(() => setDetailQuery(deferredSearch), 150);
    return () => clearTimeout(timer);
  }, [needsDetail, deferredSearch, setDetailQuery]);
  // The last search without header terms, shown while the first one with them is answered.
  const [settledSearch, setSettledSearch] = useState('');
  // Kept in step while rendering (React's pattern for state that follows other state).
  if (!needsDetail && settledSearch !== deferredSearch) setSettledSearch(deferredSearch);
  // What the list shows: the search typed, or until the backend has answered it, the last
  // search it fully answered, so the list never mixes one search's terms with another's matches.
  const shownSearch = !needsDetail ? deferredSearch : (detailMatch.applied ?? settledSearch);
  // Also after a restart or reconnect, while the same search is asked again.
  const searchingHeaders = needsDetail && (detailMatch.applied !== deferredSearch || detailMatch.pending);
  // Bodies take longer: say so, and how far it has got.
  const searchingLabel = !compiled.needsBody
    ? 'Searching headers…'
    : detailMatch.progress
      ? `Searching bodies… ${detailMatch.progress.done.toLocaleString()} of ${detailMatch.progress.total.toLocaleString()}`
      : 'Searching bodies…';
  const shown = useMemo(() => compileFilter(shownSearch, quickFilter), [shownSearch, quickFilter]);
  // Requests from before a backend restart come first, read-only (only their summaries are left).
  const staleIds = useMemo(() => new Set(previous.map((e) => e.id)), [previous]);
  // Clear hides rows first, so it can be undone, and deletes them after.
  // Once a Clear goes through (no Undo), the refusals shown when it was clicked go with the
  // traffic: they're about it. Any that came while Undo was offered stay.
  const refusedAtClear = useRef<RefusedConnections | undefined>(undefined);
  const forgetRefused = (seen: RefusedConnections | undefined): void => {
    if (seen) void send({ command: 'clearRefused', seen }).catch(() => undefined);
  };
  const clearing = useUndoableClear((ids) => {
    removeExchanges(ids);
    forgetRefused(refusedAtClear.current);
  });
  const hidden = clearing.pending?.ids;
  // Hidden with the cleared list while Undo is offered, and once dismissed, unless a new host
  // has refused since or they've started over.
  const refusedShown =
    view === 'traffic' &&
    !clearing.pending &&
    !!status?.refused &&
    !alreadyDismissed(status.refused, refusedDismissed);
  const allExchanges = useMemo(() => {
    const all = previous.length > 0 ? [...previous, ...exchanges] : exchanges;
    return hidden ? all.filter((e) => !hidden.has(e.id)) : all;
  }, [previous, exchanges, hidden]);
  // detailMatch is a new object whenever its set changes (the set itself changes in place).
  const rows = useMemo(
    () =>
      allExchanges.filter(
        (e) =>
          shown.matches(e) &&
          // Requests from before a restart have no headers left to search.
          (!shown.needsDetail || (!staleIds.has(e.id) && detailMatch.matches.has(e.id))),
      ),
    [allExchanges, shown, staleIds, detailMatch],
  );
  // A row as shown while Hide Secrets is on: only rows in view are masked (TrafficList). Filtering
  // and search use real values. Rows from before a restart can't be checked.
  const shownRow = useCallback(
    (e: ExchangeSummary): ExchangeSummary => (staleIds.has(e.id) ? staleSummary(e) : maskSummary(e, masking)),
    [staleIds, masking],
  );
  // Only those in the list: not ones a Clear is hiding while it can be undone.
  const unsearchable = useMemo(
    () => (shown.needsDetail ? allExchanges.filter((e) => staleIds.has(e.id)).length : 0),
    [shown, allExchanges, staleIds],
  );
  const detailError = shown.needsDetail ? detailMatch.error : undefined;
  // Partly searched, among the rows the search could show (the quick filter and its other terms
  // allowing): those it found, or might have.
  const partlySearched = useMemo(
    () =>
      shown.needsBody
        ? allExchanges.filter((e) => shown.matches(e) && !staleIds.has(e.id) && detailMatch.partial.has(e.id))
            .length
        : 0,
    [shown, allExchanges, staleIds, detailMatch],
  );
  const selected = selectedId ? allExchanges.find((e) => e.id === selectedId) : undefined;
  const exportable = useMemo(() => rows.filter((e) => !staleIds.has(e.id)), [rows, staleIds]);

  const browsers = status?.browsers ?? [];
  // The one picked, unless a rescan no longer finds it.
  const browserId = browsers.some((b) => b.id === selectedBrowser) ? selectedBrowser : browsers[0]?.id || '';

  const closeHelp = (returnFocus: boolean): void => {
    setShowHelp(false);
    if (returnFocus) helpButtonRef.current?.focus();
  };

  const onListKey = (event: React.KeyboardEvent): void => {
    if (event.key === 'Escape') {
      setSelectedId(undefined);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const current = selectedId ? rows.findIndex((e) => e.id === selectedId) : -1;
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next = rows[Math.min(rows.length - 1, Math.max(0, current + step))];
    if (next) setSelectedId(next.id);
  };

  const composed = composedId ? allExchanges.find((e) => e.id === composedId) : undefined;
  const pluginActive = (plugin: string): boolean => !!status?.plugins.find((s) => s.name === plugin)?.active;
  const activeComposerExtensions = composerExtensions.filter(({ plugin }) => pluginActive(plugin));

  /** Opens a captured request in the Compose tab. */
  const editAndResend = async (exchange: ExchangeSummary): Promise<void> => {
    const detail = (await send({ command: 'getExchange', exchangeId: exchange.id })) as ExchangeDetail;
    const body = detail.requestBody?.size
      ? ((await send({ command: 'getBody', exchangeId: exchange.id, side: 'request' })) as BodyContent | null)
      : null;
    const own = draftFromExchange(exchange, detail, body);
    // A plugin may fill in what the app can't, such as a gRPC call's message as JSON.
    const edit = await runFromExchange(
      activeComposerExtensions,
      exchange,
      draftToRequest(own.draft),
      pluginApi,
    );
    const filled = edit ? { draft: requestToDraft(edit.request), note: edit.note } : own;
    const current = draftRef.current;
    // Unsent edits can come back with Undo.
    const unsent = !sameDraft(current, EMPTY_DRAFT) && !sameDraft(current, settledDraft);
    setReplacedDraft(unsent ? current : undefined);
    setDraft(filled.draft);
    setSettledDraft(filled.draft);
    setDraftNote(
      [filled.note, unsent ? 'Replaced the request you were writing.' : undefined]
        .filter(Boolean)
        .join(' ') || undefined,
    );
    setComposedId(undefined);
    setView('compose');
  };

  /** Sends from the Compose tab: plugins get to change it first (e.g. fill in variables). */
  const sendComposed = async (request: ComposerRequest): Promise<void> => {
    const next = forSending(await runBeforeSend(activeComposerExtensions, request, pluginApi));
    checkSendSize(next);
    const sent = draft;
    const { exchangeId } = (await send({ command: 'composeSend', request: next })) as { exchangeId: string };
    setComposedId(exchangeId);
    setSettledDraft(sent);
  };

  /** Plugins' sections for an exchange's detail pane, from running plugins only. */
  const sectionsFor = (exchange: ExchangeSummary): DetailSection[] =>
    // A request from before a restart has nothing left for a plugin to look up.
    staleIds.has(exchange.id)
      ? []
      : exchangeSections
          .filter(({ plugin, section }) => {
            if (!pluginActive(plugin)) return false;
            try {
              return section.appliesTo?.(exchange) ?? true;
            } catch {
              return false;
            }
          })
          .map(({ plugin, section }) => {
            const Section = section.component;
            const masks = section.masksSecrets === true;
            return {
              key: `${plugin}:${section.id}`,
              label: section.label,
              masksSecrets: masks,
              content: (
                // Reset per exchange, so one that broke doesn't stay broken for the next.
                <PluginErrorBoundary key={`${plugin}:${session}:${exchange.id}`} label={section.label}>
                  <Section
                    exchange={exchange}
                    api={pluginApi(plugin)}
                    {...(masks ? { secretsHidden: hideSecrets } : {})}
                  />
                </PluginErrorBoundary>
              ),
            };
          });

  /** Wirescry's own actions for an exchange. */
  const builtInActions = (exchange: ExchangeSummary): ExchangeActionButton[] =>
    exchange.websocket
      ? []
      : [
          {
            key: 'wirescry:edit-and-resend',
            label: 'Edit and resend…',
            run: () => {
              setMessage(undefined);
              editAndResend(exchange).catch((error: unknown) =>
                setMessage(`Couldn't open it in Compose: ${(error as Error)?.message ?? error}`),
              );
            },
          },
        ];

  /** Actions offered for an exchange: Wirescry's own, then those of running plugins. */
  const actionsFor = (exchange: ExchangeSummary): ExchangeActionButton[] =>
    // A request from before a restart has nothing left to work with.
    staleIds.has(exchange.id) ? [] : [...builtInActions(exchange), ...pluginExchangeActions(exchange)];

  const pluginExchangeActions = (exchange: ExchangeSummary): ExchangeActionButton[] =>
    exchangeActions
      .filter(({ plugin, action }) => {
        if (!pluginActive(plugin)) return false;
        try {
          return action.appliesTo?.(exchange) ?? true;
        } catch {
          return false;
        }
      })
      .map(({ plugin, action }) => ({
        key: `${plugin}:${action.id}`,
        label: action.label,
        run: () => {
          setMessage(undefined);
          // A plugin's failure is shown, not thrown at the app.
          Promise.resolve()
            .then(() => action.run(exchange, pluginApi(plugin)))
            .catch((error: unknown) =>
              setMessage(
                `${action.label.replace(/…$/, '')} didn't work: ${(error as Error)?.message ?? error}`,
              ),
            );
        },
      }));

  /** The right-click menu on a traffic row. */
  const showRowMenu = async (exchange: ExchangeSummary): Promise<void> => {
    setSelectedId(exchange.id);
    const actions = actionsFor(exchange);
    const stale = staleIds.has(exchange.id);
    // Not while it can't be masked yet (or at all): it would copy what isn't shown.
    const unchecked = hideSecrets && (stale || !masking.covered);
    const choices: MenuChoice[] = [
      unchecked
        ? {
            id: 'copy-url',
            label: stale ? 'Copy URL (can’t be checked for secrets)' : 'Copy URL (checking for secrets…)',
            enabled: false,
          }
        : { id: 'copy-url', label: 'Copy URL' },
      ...(exchange.websocket || stale
        ? []
        : hideSecrets
          ? [
              unchecked
                ? { id: 'copy-curl', label: 'Copy as curl (checking for secrets…)', enabled: false }
                : { id: 'copy-curl', label: 'Copy as curl' },
              { id: 'copy-curl-real', label: 'Copy as curl (with secrets)' },
            ]
          : [{ id: 'copy-curl', label: 'Copy as curl' }]),
      ...(actions.length > 0 ? [{ separator: true as const }] : []),
      // Within what a menu accepts: short labels, and at most 40 items.
      ...actions.slice(0, 30).map((a) => ({ id: a.key, label: a.label.slice(0, 100) })),
    ];
    let chosen: string | undefined;
    try {
      chosen = await window.wirescry.showMenu(choices);
    } catch (error) {
      setMessage(`Couldn't show the menu: ${(error as Error).message}`);
      return;
    }
    try {
      // What's shown: masked while Hide Secrets is on, except Copy as curl (with secrets), which
      // copies the real request.
      if (chosen === 'copy-url' && !unchecked)
        await navigator.clipboard.writeText(hideSecrets ? maskSummary(exchange, masking).url : exchange.url);
      else if (chosen === 'copy-curl' && !unchecked)
        await navigator.clipboard.writeText(
          (await fetchCurlCommand(exchange, send, hideSecrets ? masking : undefined)).command,
        );
      else if (chosen === 'copy-curl-real')
        await navigator.clipboard.writeText((await fetchCurlCommand(exchange, send)).command);
      else actions.find((a) => a.key === chosen)?.run();
    } catch (error) {
      setMessage(`Couldn't copy: ${(error as Error).message}`);
    }
  };

  /**
   * Exports what the list shows (the filter applies), in list order, with secrets redacted
   * unless `redact` is false.
   */
  const exportHar = async (redact = true): Promise<void> => {
    setMessage(undefined);
    setNotice(undefined);
    setHarBusy(true);
    try {
      const result = await window.wirescry.exportHar(
        exportable.map((e) => e.id),
        { redact },
      );
      if (result.name) setNotice(exportNotice(result, rows.length - exportable.length));
    } catch (error) {
      setMessage(`Couldn't export: ${(error as Error).message}`);
    } finally {
      setHarBusy(false);
    }
  };

  const importHar = async (): Promise<void> => {
    setMessage(undefined);
    setNotice(undefined);
    setHarBusy(true);
    try {
      const result = await window.wirescry.importHar();
      if (result.name) {
        const imported = result.imported ?? 0;
        const problems = (result.problems ?? []).join(' ');
        if (imported === 0) {
          setMessage(`Nothing to import from ${result.name}.${problems ? ` ${problems}` : ''}`);
          return;
        }
        setNotice(importNotice(result));
      }
    } catch (error) {
      setMessage(`Couldn't import: ${(error as Error).message}`);
    } finally {
      setHarBusy(false);
    }
  };

  const launch = async (): Promise<void> => {
    setMessage(undefined);
    try {
      await send({ command: 'launchBrowser', browserId });
    } catch (error) {
      setMessage((error as Error).message);
    }
  };

  let stateLabel: string;
  if (backendState.state === 'failed') stateLabel = 'Proxy stopped';
  // After the first connection, a gap means the backend is restarting.
  else if (!connected) stateLabel = session > 0 ? 'Proxy restarting…' : 'Starting…';
  else stateLabel = `Proxy on 127.0.0.1:${status?.proxyPort}`;

  const filtered = search.trim() !== '' || quickFilter !== 'all';

  /** Arrow keys, Home and End move between the quick-filter chips, as in any radio group. */
  const onChipKey = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const index = QUICK_FILTERS.findIndex((f) => f.id === quickFilter);
    const last = QUICK_FILTERS.length - 1;
    const next =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? index === last
          ? 0
          : index + 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? index === 0
            ? last
            : index - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    setQuickFilter(QUICK_FILTERS[next]!.id);
    const chips = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    chips[next]?.focus();
  };

  const clearAll = (): void => {
    setSelectedId(undefined);
    refusedAtClear.current = status?.refused;
    // Nothing listed, so nothing to undo: the refusals go now.
    if (allExchanges.length === 0) forgetRefused(status?.refused);
    clearing.clear(allExchanges.map((e) => e.id));
  };

  // Commands from the app menu (and their shortcuts), handled with the latest state.
  const menuHandlers = useRef<(command: MenuCommand) => void>(() => {});
  useEffect(() => {
    menuHandlers.current = (command) => {
      if (command === 'find') {
        setView('traffic');
        requestAnimationFrame(() => {
          searchRef.current?.focus();
          searchRef.current?.select();
        });
      } else if (command === 'toggle-hide-secrets') {
        // About the screen, so it works with no proxy too.
        changeHideSecrets(!hideSecrets);
      } else if (!connected) {
        return;
      } else if (command === 'import-har') {
        if (!harBusy) void importHar();
      } else if (command === 'export-har' || command === 'export-har-unredacted') {
        if (!harBusy && exportable.length > 0) void exportHar(command === 'export-har');
      } else if (command === 'toggle-recording') {
        void send({ command: 'setPaused', paused: !paused });
      } else if (command === 'clear') {
        // Not while typing: Cmd/Ctrl+K mustn't wipe the list from a text field.
        const focused = document.activeElement as HTMLElement | null;
        const typing =
          focused?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(focused?.tagName ?? '');
        if (!typing) clearAll();
      }
      // The menu ticks Pause Recording itself when clicked; put it back if nothing changed.
      window.wirescry.setMenuState({
        connected,
        canExport: exportable.length > 0 && !harBusy,
        paused,
        secretsHidden: hideSecrets,
      });
    };
  });
  useEffect(() => window.wirescry.onMenuCommand((command) => menuHandlers.current(command)), []);
  useEffect(() => {
    window.wirescry.setMenuState({
      connected,
      canExport: exportable.length > 0 && !harBusy,
      paused,
      secretsHidden: hideSecrets,
    });
  }, [connected, exportable.length, harBusy, paused, hideSecrets]);
  const composedShown = composed && hideSecrets ? shownRow(composed) : composed;

  return (
    <SecretsProviders hidden={hideSecrets} masking={masking}>
      <div className="app">
        <header className="toolbar">
          <h1>Wirescry</h1>
          {connected && status ? (
            <button
              type="button"
              className="pill live"
              data-testid="proxy-status"
              title="Copy the proxy address"
              onClick={() => {
                const show = (result: 'Copied' | 'Couldn’t copy'): void => {
                  setPillCopied(result);
                  setTimeout(() => setPillCopied(undefined), 1500);
                };
                navigator.clipboard.writeText(`127.0.0.1:${status.proxyPort}`).then(
                  () => show('Copied'),
                  () => show('Couldn’t copy'),
                );
              }}
            >
              {pillCopied ?? stateLabel}
            </button>
          ) : (
            <span className="pill" data-testid="proxy-status">
              {stateLabel}
            </span>
          )}
          {paused && <span className="pill paused">Recording paused</span>}
          <nav className="views" aria-label="View">
            <button
              type="button"
              className={`tab ${view === 'traffic' ? 'active' : ''}`}
              aria-current={view === 'traffic' ? 'page' : undefined}
              onClick={() => setView('traffic')}
            >
              Traffic
            </button>
            <button
              type="button"
              className={`tab ${view === 'compose' ? 'active' : ''}`}
              aria-current={view === 'compose' ? 'page' : undefined}
              onClick={() => setView('compose')}
            >
              Compose
            </button>
            <button
              type="button"
              className={`tab ${view === 'setup' ? 'active' : ''}`}
              aria-current={view === 'setup' ? 'page' : undefined}
              onClick={() => setView('setup')}
            >
              Setup
            </button>
            {pluginViews.map((p) => (
              <button
                key={p.key}
                type="button"
                className={`tab ${view === p.key ? 'active' : ''}`}
                aria-current={view === p.key ? 'page' : undefined}
                onClick={() => setView(p.key)}
              >
                {p.view.label}
                {badges[p.key] && (
                  <>
                    <span className={`tab-badge ${badges[p.key]!.tag ? 'tag' : ''}`} aria-hidden="true">
                      {badges[p.key]!.text}
                    </span>
                    {/* Read with the tab's name, e.g. "Breakpoints, 2 waiting". */}
                    <span className="visually-hidden">
                      {', '}
                      {badges[p.key]!.label ??
                        (badges[p.key]!.tag ? badges[p.key]!.text : `${badges[p.key]!.text} waiting`)}
                    </span>
                  </>
                )}
              </button>
            ))}
          </nav>
          <div className="toolbar-actions">
            {agentActive(mcp, now) && (
              <button
                type="button"
                className="pill agent-active"
                title="An AI agent read captured traffic in the last minute, through MCP. Click for details."
                onClick={() => {
                  setView('setup');
                  requestAnimationFrame(() => document.getElementById(MCP_SECTION_ID)?.scrollIntoView());
                }}
              >
                Agent active
              </button>
            )}
            {hideSecrets && (
              <button
                type="button"
                className={masking.full ? 'pill secrets-hidden full' : 'pill secrets-hidden'}
                title={
                  'Secrets are hidden in the traffic list and details. Compose, Edit and resend, and plugin views show real values. Click to show secrets.' +
                  (masking.full
                    ? ' Some values seen earlier may not be hidden: Wirescry’s list of them is full.'
                    : '')
                }
                onClick={() => changeHideSecrets(false)}
              >
                Secrets hidden{masking.full ? ' (list full)' : ''}
              </button>
            )}
            {browsers.length > 0 ? (
              <>
                {browsers.length > 1 && (
                  <select
                    aria-label="Browser"
                    value={browserId}
                    onChange={(e) => setSelectedBrowser(e.target.value)}
                  >
                    {browsers.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  onClick={launch}
                  disabled={!connected}
                  aria-label={`Launch ${browsers.find((b) => b.id === browserId)?.name ?? 'browser'}`}
                >
                  {/* With a browser menu beside it, the menu already names the browser. */}
                  {browsers.length > 1 ? 'Launch' : `Launch ${browsers[0]?.name ?? 'browser'}`}
                </button>
              </>
            ) : (
              <button type="button" className="secondary" onClick={() => setView('setup')}>
                Set up traffic
              </button>
            )}
          </div>
        </header>

        {/* Plugin views stay mounted while hidden, so switching tabs keeps unsaved edits. */}
        {pluginViews.map((p) => (
          <div key={`${p.key}:${session}`} hidden={view !== p.key} className="plugin-view-host">
            <PluginView
              view={p.view}
              status={status?.plugins.find((s) => s.name === p.plugin)}
              api={pluginApi(p.plugin)}
            />
          </div>
        ))}

        {/* Kept mounted while hidden, so plugin panels keep their state. */}
        <div hidden={view !== 'compose'} className="plugin-view-host">
          <ComposerView
            draft={draft}
            onChange={setDraft}
            note={draftNote}
            onDismissNote={() => {
              setDraftNote(undefined);
              setReplacedDraft(undefined);
            }}
            onUndo={
              replacedDraft
                ? () => {
                    setDraft(replacedDraft);
                    setReplacedDraft(undefined);
                    setDraftNote(undefined);
                  }
                : undefined
            }
            announcement={
              !composed
                ? undefined
                : composed.failure
                  ? 'The request failed.'
                  : composed.status !== undefined
                    ? `Response: ${`${composed.status} ${composedShown?.statusMessage ?? ''}`.trim()}${
                        composed.responding && !staleIds.has(composed.id) ? ', still receiving' : ''
                      }`
                    : 'Waiting for the response…'
            }
            connected={connected}
            onSend={sendComposed}
            onCancel={
              // Until the response has fully arrived, so a stream or long download can be stopped too.
              composed && canCancel(composed, staleIds.has(composed.id), uncancellable)
                ? () => {
                    const id = composed.id;
                    void send({ command: 'composeCancel', exchangeId: id })
                      .catch(() => undefined)
                      // Cancelled, or nothing left to cancel: either way Cancel has done its job.
                      .then(() => setUncancellable((ids) => new Set(ids).add(id)));
                  }
                : undefined
            }
            response={
              composed && (
                <DetailPane
                  summary={composed}
                  send={send}
                  onClose={() => setComposedId(undefined)}
                  actions={actionsFor(composed)}
                  stale={staleIds.has(composed.id)}
                  sections={sectionsFor(composed)}
                  responseFirst
                />
              )
            }
            panels={activeComposerExtensions.flatMap(({ plugin, extension }) => {
              const Panel = extension.panel;
              if (!Panel) return [];
              return [
                <PluginErrorBoundary key={`${plugin}:${session}`} label="Compose panel">
                  <Panel
                    api={pluginApi(plugin)}
                    request={draftToRequest(draft)}
                    setRequest={(request) => {
                      const loaded = requestToDraft(request);
                      setDraft(loaded);
                      setSettledDraft(loaded);
                      setDraftNote(undefined);
                      setReplacedDraft(undefined);
                    }}
                  />
                </PluginErrorBoundary>,
              ];
            })}
          />
        </div>

        {view === 'setup' && status && (
          <SetupPage
            status={status}
            mcp={mcp}
            connected={connected}
            send={send}
            onLaunched={() => setView('traffic')}
            onShowTraffic={(query) => {
              // Added to what's there, so a search in progress isn't lost.
              setSearch((current) =>
                current.includes(query) ? current : `${current.trim()} ${query}`.trim(),
              );
              setView('traffic');
            }}
          />
        )}

        {view === 'traffic' && (
          <>
            <div className="filterbar">
              <input
                ref={searchRef}
                type="search"
                className="search"
                placeholder="Search, or filter: status>=400 host=api.*"
                aria-label="Search traffic"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setSearch('');
                }}
              />
              <button
                type="button"
                className="icon help-button"
                aria-label="Search syntax"
                aria-expanded={showHelp}
                aria-controls={showHelp ? 'filter-help' : undefined}
                ref={helpButtonRef}
                onClick={() => setShowHelp((v) => !v)}
              >
                ?
              </button>
              <div className="chips" role="radiogroup" aria-label="Quick filter" onKeyDown={onChipKey}>
                {QUICK_FILTERS.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    role="radio"
                    aria-checked={quickFilter === f.id}
                    // One Tab stop for the group; arrow keys move between chips.
                    tabIndex={quickFilter === f.id ? 0 : -1}
                    className={`chip ${quickFilter === f.id ? 'active' : ''}`}
                    onClick={() => setQuickFilter(f.id)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              {/* In narrower windows, the chips become a menu. */}
              <select
                className="quick-select"
                aria-label="Quick filter"
                value={quickFilter}
                onChange={(e) => setQuickFilter(e.target.value as QuickFilter)}
              >
                {QUICK_FILTERS.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.id === 'all' ? 'All types' : f.label}
                  </option>
                ))}
              </select>
              <div className="filter-actions">
                <span className="muted count" data-testid="row-count">
                  {searchingHeaders
                    ? searchingLabel
                    : filtered
                      ? `${rows.length.toLocaleString()} of ${allExchanges.length.toLocaleString()}`
                      : `${allExchanges.length.toLocaleString()} ${allExchanges.length === 1 ? 'request' : 'requests'}`}
                </span>
                <button
                  type="button"
                  className="secondary"
                  title="Open a HAR file, e.g. one saved from a browser's developer tools"
                  onClick={() => void importHar()}
                  disabled={!connected || harBusy}
                >
                  Import HAR
                </button>
                <button
                  type="button"
                  className="secondary"
                  title={
                    (filtered ? 'Save the requests shown as a HAR file' : 'Save all requests as a HAR file') +
                    ', with secrets redacted. File › Export HAR Without Redaction keeps them.'
                  }
                  onClick={() => void exportHar()}
                  disabled={!connected || harBusy || exportable.length === 0}
                >
                  Export HAR
                </button>
                <button
                  type="button"
                  className="secondary"
                  // Recording only: breakpoints, which pause requests, are a different thing.
                  onClick={() => void send({ command: 'setPaused', paused: !paused })}
                  disabled={!connected}
                >
                  {paused ? 'Resume recording' : 'Pause recording'}
                </button>
                <button type="button" className="secondary" onClick={clearAll} disabled={!connected}>
                  Clear
                </button>
              </div>
            </div>
            {(compiled.errors.length > 0 ||
              compiled.hints.length > 0 ||
              unsearchable > 0 ||
              partlySearched > 0 ||
              detailError) && (
              <div className="filter-notes" role="status">
                {compiled.errors.map((e) => (
                  <span key={e} className="error">
                    {e}
                  </span>
                ))}
                {detailError && <span className="error">Couldn&apos;t search headers: {detailError}</span>}
                {compiled.hints.map((h) => (
                  <span key={h} className="muted">
                    {h}
                  </span>
                ))}
                {partlySearched > 0 && (
                  <span className="muted">
                    {partlySearched.toLocaleString()}{' '}
                    {partlySearched === 1 ? "request wasn't" : "requests weren't"} fully searched: their
                    bodies are over {MAX_SEARCHED_MB} MB decoded, weren&apos;t kept in full, or couldn&apos;t
                    be decoded.
                  </span>
                )}
                {unsearchable > 0 && (
                  <span className="muted">
                    {unsearchable.toLocaleString()} {unsearchable === 1 ? 'request' : 'requests'} from before
                    the restart can&apos;t be searched by header or body.
                  </span>
                )}
              </div>
            )}
            {showHelp && (
              // Zero-height anchor, so the popup opens just below the toolbar and any notes.
              <div className="filter-help-anchor">
                <FilterHelp
                  onPick={(query) => {
                    setSearch(query);
                    setShowHelp(false);
                    searchRef.current?.focus();
                  }}
                  onClose={closeHelp}
                  toggle={helpButtonRef}
                />
              </div>
            )}
          </>
        )}

        {backendState.state === 'failed' && (
          <div className="banner error actions" role="alert">
            <span>{backendState.message}</span>
            <button type="button" onClick={() => void window.wirescry.restartBackend()}>
              Restart proxy
            </button>
            <button type="button" className="secondary" onClick={() => void window.wirescry.showLog()}>
              Show log
            </button>
          </div>
        )}
        {restartNotice && backendState.state !== 'failed' && (
          <div className="banner notice restart-notice" role="status">
            <span>
              {restartNotice.crashed
                ? `Wirescry's proxy stopped unexpectedly at ${new Date(restartNotice.at).toLocaleTimeString()} and restarted.`
                : `Wirescry's proxy restarted.`}
              {restartNotice.kept > 0 &&
                ` The ${restartNotice.kept === 1 ? 'request' : `${restartNotice.kept.toLocaleString()} requests`} from before ${restartNotice.kept === 1 ? 'is' : 'are'} still listed, dimmed, but ${restartNotice.kept === 1 ? 'its' : 'their'} headers and bodies were lost.`}
              {restartNotice.dropped > 0 &&
                ` ${restartNotice.dropped === 1 ? 'One paused request was' : `${restartNotice.dropped} paused requests were`} let go.`}
            </span>
            {restartNotice.crashed && (
              <button type="button" className="secondary" onClick={() => void window.wirescry.showLog()}>
                Show log
              </button>
            )}
            <button type="button" className="icon" aria-label="Dismiss" onClick={dismissRestartNotice}>
              ×
            </button>
          </div>
        )}
        {message && (
          <div className="banner error" role="alert">
            <span>{message}</span>
            <button type="button" className="icon" aria-label="Dismiss" onClick={() => setMessage(undefined)}>
              ×
            </button>
          </div>
        )}
        {clearing.pending && (
          <div
            className="banner notice"
            role="status"
            // Undo stays offered while the pointer or focus is on it.
            onMouseEnter={() => clearing.hold(true)}
            onMouseLeave={() => clearing.hold(false)}
            onFocus={() => clearing.hold(true)}
            onBlur={() => clearing.hold(false)}
          >
            <span>
              Cleared{' '}
              {clearing.pending.ids.size === 1
                ? 'one request'
                : `${clearing.pending.ids.size.toLocaleString()} requests`}
              .
            </span>
            <button type="button" className="secondary" onClick={clearing.undo}>
              Undo
            </button>
            <button type="button" className="icon" aria-label="Dismiss" onClick={clearing.dismiss}>
              ×
            </button>
          </div>
        )}
        {/* Announced once as it appears, not each time its count changes. */}
        <div className="visually-hidden" role="status">
          {refusedShown ? 'Some HTTPS connections refused Wirescry’s certificate.' : ''}
        </div>
        {refusedShown && status?.refused && (
          <div className="banner notice refused-notice">
            <span>
              {refusedSummary(status.refused)} {refusedWhy(status.refused.count)}{' '}
              <a href={REFUSED_HELP_URL} target="_blank" rel="noreferrer">
                How to fix this
              </a>
            </span>
            <button
              type="button"
              className="icon"
              aria-label="Dismiss"
              onClick={() => setRefusedDismissed(status.refused)}
            >
              ×
            </button>
          </div>
        )}
        {notice && (
          <div className="banner notice" role="status">
            <span>{notice}</span>
            <button type="button" className="icon" aria-label="Dismiss" onClick={() => setNotice(undefined)}>
              ×
            </button>
          </div>
        )}

        {view === 'traffic' && (
          <div
            className="main"
            ref={mainRef}
            style={{ '--detail-size': `${(detailSize * 100).toFixed(1)}%` } as React.CSSProperties}
          >
            <TrafficList
              rows={rows}
              {...(hideSecrets ? { shown: shownRow } : {})}
              staleIds={staleIds}
              selectedId={selectedId}
              onSelect={setSelectedId}
              onKeyDown={onListKey}
              // The row as captured, not as shown: its actions use real values.
              onContextMenu={(exchange) => void showRowMenu(exchange)}
              empty={
                !connected ? null : allExchanges.length === 0 ? (
                  <>
                    No traffic yet. Launch a browser, or see{' '}
                    <button type="button" className="link" onClick={() => setView('setup')}>
                      Setup
                    </button>{' '}
                    for other ways to send traffic through 127.0.0.1:{status?.proxyPort}.
                  </>
                ) : searchingHeaders ? (
                  <>{searchingLabel}</>
                ) : (
                  <>No requests match the current search or filter.</>
                )
              }
            />
            {selected && (
              <>
                <Splitter
                  stacked={stacked}
                  size={detailSize}
                  onChange={resizeDetail}
                  onCommit={(size) => saveDetailSize(sizeKey, size ?? detailSize)}
                  container={mainRef}
                />
                <DetailPane
                  summary={selected}
                  send={send}
                  onClose={() => setSelectedId(undefined)}
                  actions={actionsFor(selected)}
                  stale={staleIds.has(selected.id)}
                  sections={sectionsFor(selected)}
                  // Only what the list shows: a request the search hides would open with no row to go with it.
                  followingRequest={(target) => followingRequest(rows, selected, target)}
                  onSelectExchange={setSelectedId}
                />
              </>
            )}
          </div>
        )}
      </div>
    </SecretsProviders>
  );
}

/** Whether Hide Secrets is on, and the known values it masks with, for the views below. */
function SecretsProviders({
  hidden,
  masking,
  children,
}: {
  hidden: boolean;
  masking: Masking;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <SecretsHidden.Provider value={hidden}>
      <KnownSecrets.Provider value={masking}>{children}</KnownSecrets.Provider>
    </SecretsHidden.Provider>
  );
}
