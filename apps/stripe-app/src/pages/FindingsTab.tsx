import { Box, DataTable } from '@stripe/ui-extension-sdk/ui';
import { useNavigation } from '@stripe/ui-extension-sdk/navigation';
import { scanCoverage } from '@kirbege/stripe';
import { useScan } from '../scan/ScanContext';
import { CONFIDENCE_STATUS, findingRows } from '../scan/present';
import { NoResult, ScanControls } from './ScanControls';

export function FindingsTab() {
  const { state } = useScan();
  const { navigateToAppRoute } = useNavigation();
  if (state.status !== 'done') {
    return (
      <Box css={{ stack: 'y', gap: 'large' }}>
        <ScanControls />
        <NoResult />
      </Box>
    );
  }
  const rows = findingRows(state.result);
  return (
    <Box css={{ stack: 'y', gap: 'large' }}>
      <ScanControls />
      <DataTable
        columns={[
          { key: 'confidence', label: 'Confidence', cell: { type: 'status', statusMap: CONFIDENCE_STATUS } },
          { key: 'customer', label: 'Customer', cell: { type: 'id' } },
          { key: 'period', label: 'Period' },
          { key: 'counted', label: 'Meter counted' },
          { key: 'billed', label: 'Invoice billed' },
          { key: 'amount', label: 'Difference' },
          { key: 'invoice', label: 'Invoice', cell: { type: 'id' } },
        ]}
        items={rows}
        pagination={{ pageSize: 25 }}
        emptyMessage={scanCoverage(state.result) ?? 'No findings.'}
        onRowClick={(item) => navigateToAppRoute({ key: 'finding', params: { id: String(item.id) } })}
      />
    </Box>
  );
}
