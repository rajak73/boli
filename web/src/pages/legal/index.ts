// The policy pages, loaded on demand as one chunk (App.tsx): buyers rarely open them, so they stay out of
// the main bundle.
export { TermsPage } from './Terms';
export { PrivacyPage } from './Privacy';
export { RefundsPage } from './Refunds';
export { ShippingPage } from './Shipping';
export { SellerTermsPage } from './SellerTerms';
export { ProhibitedItemsPage } from './ProhibitedItems';
