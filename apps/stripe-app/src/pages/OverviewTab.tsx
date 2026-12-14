import { Banner, Box, Inline, List, ListItem, OverviewPage, PageModule } from '@stripe/ui-extension-sdk/ui';
import { scanAdvice, scanCoverage } from '@kirbege/stripe';
import { useScan } from '../scan/ScanContext';
import { countsByConfidence, overbilled, SCAN_LIMITS, summaryTiles } from '../scan/present';
import { NoResult, ScanControls } from './ScanControls';

export function OverviewTab() {
  const { state } = useScan();
  if (state.status !== 'done') {
    return (
      <Box css={{ stack: 'y', gap: 'large' }}>
        <ScanControls />
        <NoResult />
      </Box>
    );
  }
  const r = state.result;
  const over = overbilled(r);
  const coverage = scanCoverage(r);
  return (
    <OverviewPage
      primaryColumn={
        <>
          <PageModule title="Scan">
            <ScanControls />
          </PageModule>
          <PageModule title={`Invoices finalized ${r.scannedFrom.slice(0, 10)} to ${r.scannedTo.slice(0, 10)}`}>
            <Box css={{ stack: 'x', gap: 'medium' }}>
              {summaryTiles(r).map((t) => (
                <Box key={t.label} css={{ width: 'fill', stack: 'y', gap: 'xxsmall', padding: 'medium', borderRadius: 'medium', backgroundColor: 'surface' }}>
                  <Inline css={{ font: 'caption', color: 'secondary' }}>{t.label}</Inline>
                  <Inline css={{ font: 'subtitle', fontWeight: 'semibold' }}>{t.value}</Inline>
                  {t.note ? <Inline css={{ font: 'caption', color: 'secondary' }}>{t.note}</Inline> : null}
                </Box>
              ))}
            </Box>
          </PageModule>
          <PageModule title="What it means">
            <Box css={{ stack: 'y', gap: 'small' }}>
              <Inline>{coverage ?? scanAdvice(r)}</Inline>
              {over ? <Banner type="caution" title={`Billed more than the meter now counts: ${over}`} description="Check before crediting: an event cancelled after the invoice was finalized can explain it." /> : null}
            </Box>
          </PageModule>
        </>
      }
      secondaryColumn={
        <>
          <PageModule title="Findings by confidence">
            <List>
              {countsByConfidence(r).map((c) => (
                <ListItem key={c.label} id={c.label} title={<Inline>{c.label}</Inline>} value={<Inline>{String(c.count)}</Inline>} />
              ))}
            </List>
          </PageModule>
          <PageModule title="What this scan cannot see">
            <Inline css={{ color: 'secondary' }}>{SCAN_LIMITS}</Inline>
          </PageModule>
        </>
      }
    />
  );
}
