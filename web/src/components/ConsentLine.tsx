// The consent shown next to every sign-in (Login page and the in-room login sheet). Signing in after reading
// it records `acceptedTermsVersion` (lib/platform.ts TERMS_VERSION) on the account. The links open in a new
// tab so a half-finished OTP sign-in isn't lost.
import { NewTabNote } from './ui';

export function ConsentLine({ className = '' }: { className?: string }) {
  const link = 'font-semibold text-white/90 underline underline-offset-2';
  return (
    <p className={`text-center text-xs leading-relaxed text-muted ${className}`}>
      By continuing you confirm you are 18+ and agree to Boli’s{' '}
      <a href="/legal/terms" target="_blank" rel="noopener" className={link}>
        Terms of Use
        <NewTabNote />
      </a>{' '}
      and{' '}
      <a href="/legal/privacy" target="_blank" rel="noopener" className={link}>
        Privacy Policy
        <NewTabNote />
      </a>
      .
    </p>
  );
}
