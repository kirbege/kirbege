import { AppRouter, NavigationProvider } from '@stripe/ui-extension-sdk/navigation';
import type { ExtensionContextValue } from '@stripe/ui-extension-sdk/context';
import { ScanProvider } from '../scan/ScanContext';
import { routes } from '../routes';

/** The Kirbege page in the Stripe Dashboard: runs the read-only scan on this account and shows what it found. */
const FullPage = (context: ExtensionContextValue) => (
  <NavigationProvider routes={routes}>
    <ScanProvider mode={context.environment.mode}>
      <AppRouter context={context} redirectOnNotFound={{ key: 'home' }} />
    </ScanProvider>
  </NavigationProvider>
);

export default FullPage;
