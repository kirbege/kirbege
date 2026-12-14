import { useAppRoute, useNavigation } from '@stripe/ui-extension-sdk/navigation';
import { Tab, Tabs } from '@stripe/ui-extension-sdk/ui/next';
import { OverviewTab } from './OverviewTab';
import { FindingsTab } from './FindingsTab';
import { NotComparedTab } from './NotComparedTab';

const DEFAULT_TAB = 'overview';

export function Home() {
  const { routeParams, key } = useAppRoute();
  const { navigateToAppRoute } = useNavigation();
  const current = (key === 'home' && routeParams.tabId) || DEFAULT_TAB;
  return (
    <Tabs selectedKey={current} onSelectionChange={(tabId) => navigateToAppRoute({ key: 'home', params: { tabId: String(tabId) } })}>
      <Tab id="overview" label="Overview"><OverviewTab /></Tab>
      <Tab id="findings" label="Findings"><FindingsTab /></Tab>
      <Tab id="not-compared" label="Not compared"><NotComparedTab /></Tab>
    </Tabs>
  );
}
