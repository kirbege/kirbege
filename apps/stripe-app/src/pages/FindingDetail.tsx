import { useNavigation } from '@stripe/ui-extension-sdk/navigation';
import { Badge, Box, DetailPage, Inline, Link, PageModule, PropertyList, PropertyListItem } from '@stripe/ui-extension-sdk/ui';
import { useScan } from '../scan/ScanContext';
import { CONFIDENCE_LABEL, findingRows, SCAN_LIMITS } from '../scan/present';

const BADGE = { confirmed: 'negative', potential: 'warning', investigate: 'info' } as const;

export function FindingDetail({ id }: { id: string }) {
  const { state } = useScan();
  const { createAppRoute } = useNavigation();
  const back = [{ type: 'link' as const, label: 'Findings', route: createAppRoute({ key: 'home', params: { tabId: 'findings' } }) }];
  const f = state.status === 'done' ? state.result.findings[Number(id)] : undefined;
  if (state.status !== 'done' || !f) {
    return (
      <DetailPage title="Finding" breadcrumbs={back} primaryColumn={
        <PageModule title="No result">
          <Inline css={{ color: 'secondary' }}>This finding belongs to a scan that is no longer on the page. Run the scan again from Findings.</Inline>
        </PageModule>
      } />
    );
  }
  const row = findingRows(state.result)[Number(id)]!;
  return (
    <DetailPage
      title={f.kind === 'silent' ? 'Meter went silent' : f.kind === 'unbilled' ? 'Counted on a meter no line bills' : 'Counted and billed differ'}
      description={`${f.customer} · ${row.period}`}
      breadcrumbs={back}
      primaryColumn={
        <>
          <PageModule title="Why">
            <Box css={{ stack: 'y', gap: 'small' }}>
              <Badge type={BADGE[f.confidence]}>{CONFIDENCE_LABEL[f.confidence]}</Badge>
              <Inline>{f.why}</Inline>
            </Box>
          </PageModule>
          <PageModule title="Details">
            <PropertyList>
              <PropertyListItem label="Meter counted" value={f.counted} />
              <PropertyListItem label="Invoice billed" value={f.invoiced} />
              <PropertyListItem label="Difference" value={row.amount} />
              <PropertyListItem label="Meter" value={f.meter} />
              <PropertyListItem label="Period" value={row.period} />
            </PropertyList>
          </PageModule>
        </>
      }
      secondaryColumn={
        <>
          <PageModule title="Invoice">
            <Box css={{ stack: 'y', gap: 'xsmall' }}>
              <Inline>{f.invoice}</Inline>
              {f.invoiceUrl ? <Link href={f.invoiceUrl}>Open the invoice</Link> : null}
            </Box>
          </PageModule>
          <PageModule title="What this scan cannot see">
            <Inline css={{ color: 'secondary' }}>{SCAN_LIMITS}</Inline>
          </PageModule>
        </>
      }
    />
  );
}
