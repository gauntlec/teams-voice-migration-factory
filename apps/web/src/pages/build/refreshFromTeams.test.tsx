import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RefreshAllVoiceAppsButton, RefreshFromTeamsButton, RefreshResultsDialog } from './refreshFromTeams';

// The results dialog's content is worked out while the dialog is closed, so with no results yet it must not read them: that took down
// the whole Call queues and Auto attendants tabs.
describe('Refresh from Teams', () => {
  const noop = () => undefined;

  it('renders with no results yet (the dialog closed)', () => {
    expect(() => renderToStaticMarkup(<RefreshResultsDialog results={null} onClose={noop} />)).not.toThrow();
  });

  it('renders for a site with nothing to refresh, one voice app and several', () => {
    const app = (rowId: string) => ({ kind: 'call_queue' as const, rowId, name: `Queue ${rowId}`, refreshed: true, changes: [] });
    for (const results of [[], [app('1')], [app('1'), app('2')]]) {
      expect(() => renderToStaticMarkup(<RefreshResultsDialog results={results} onClose={noop} />)).not.toThrow();
    }
  });

  it('shows the site and row buttons before anything has been refreshed', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <RefreshAllVoiceAppsButton base="/t/1/build" siteId="s1" onDone={noop} />
        <RefreshFromTeamsButton base="/t/1/build" kind="call-queues" row={{ id: 'r1', name: 'Reception', discovery_voice_app_id: 'v1' }} onDone={noop} />
      </QueryClientProvider>,
    );
    expect(html.match(/<button/g)?.length).toBe(2);
  });
});
