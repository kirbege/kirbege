import { createRoutes, route } from '@stripe/ui-extension-sdk/navigation';
import { FullPageView } from '@stripe/ui-extension-sdk/ui';
import { Home } from './pages/Home';
import { FindingDetail } from './pages/FindingDetail';

export const routes = createRoutes({
  home: route('/:tabId?', () => (
    <FullPageView>
      <Home />
    </FullPageView>
  )),
  // A detail page owns its header and breadcrumb: it is not inside FullPageView.
  finding: route('/findings/:id', ({ id }) => <FindingDetail id={id} />),
});

declare module '@stripe/ui-extension-sdk/navigation' {
  interface RouteRegister {
    routes: typeof routes;
  }
}
