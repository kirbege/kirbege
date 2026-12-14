import { useState } from 'react';
import { Banner, Box, Button, Inline, Select, Spinner } from '@stripe/ui-extension-sdk/ui';
import { useScan } from '../scan/ScanContext';
import { WINDOWS } from '../scan/present';

/** Choose the window and run the scan. Shown on every tab, so a scan can start from wherever the user is. */
export function ScanControls() {
  const { state, mode, run } = useScan();
  const [days, setDays] = useState<number>(90);
  const running = state.status === 'running';
  return (
    <Box css={{ stack: 'y', gap: 'medium' }}>
      <Box css={{ stack: 'x', gap: 'small', alignY: 'bottom' }}>
        <Select label="Invoices finalized in" value={String(days)} onChange={(e) => setDays(Number(e.target.value))} disabled={running}>
          {WINDOWS.map((w) => <option key={w.days} value={String(w.days)}>{w.label}</option>)}
        </Select>
        <Button type="primary" pending={running} disabled={running} onPress={() => run(days)}>
          {state.status === 'done' ? 'Scan again' : 'Run scan'}
        </Button>
        <Inline css={{ font: 'caption', color: 'secondary' }}>
          {mode === 'live' ? 'Live data, read-only' : 'Test data'}
          {state.status === 'done' ? ` · last run ${state.at.toLocaleTimeString()} · ${state.result.requests} read requests` : ''}
        </Inline>
      </Box>
      {state.status === 'failed' && (
        <Banner type="critical" title="The scan stopped" description={state.message} />
      )}
    </Box>
  );
}

/** What a tab shows before a result exists. */
export function NoResult() {
  const { state } = useScan();
  if (state.status === 'running') {
    return (
      <Box css={{ stack: 'y', alignX: 'center', gap: 'small', paddingY: 'xxlarge' }}>
        <Spinner size="large" />
        <Inline css={{ color: 'secondary' }}>Reading finalized invoices and their meters…</Inline>
      </Box>
    );
  }
  return (
    <Box css={{ stack: 'y', gap: 'xsmall', paddingY: 'large' }}>
      <Inline css={{ font: 'heading' }}>No scan yet</Inline>
      <Inline css={{ color: 'secondary' }}>
        Run a scan to compare, for each metered line on your finalized invoices, what the meter counted with what the invoice billed.
      </Inline>
    </Box>
  );
}
