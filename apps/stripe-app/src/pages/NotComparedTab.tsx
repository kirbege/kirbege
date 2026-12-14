import { Box, Inline, List, ListItem } from '@stripe/ui-extension-sdk/ui';
import { useScan } from '../scan/ScanContext';
import { NoResult, ScanControls } from './ScanControls';

/** Lines the scan read but could not compare, and why: a gap in coverage, never a finding. */
export function NotComparedTab() {
  const { state } = useScan();
  if (state.status !== 'done') {
    return (
      <Box css={{ stack: 'y', gap: 'large' }}>
        <ScanControls />
        <NoResult />
      </Box>
    );
  }
  const skipped = state.result.skipped;
  return (
    <Box css={{ stack: 'y', gap: 'large' }}>
      <ScanControls />
      {skipped.length === 0
        ? <Inline css={{ color: 'secondary' }}>{state.result.lines === 0 ? 'No metered lines were found in the window.' : 'Every metered line in the window was compared.'}</Inline>
        : (
          <List>
            {skipped.map((s, i) => <ListItem key={i} id={String(i)} title={<Inline>{s}</Inline>} />)}
          </List>
        )}
    </Box>
  );
}
