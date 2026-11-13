import { Link } from 'react-router';
import { Empty, TopBar } from '../components/ui';

/** Any URL the app doesn't know (an old link, a typo). Keeps the bottom navigation so there is a way on. */
export function NotFoundPage() {
  return (
    <div>
      <TopBar title="Page not found" back />
      <Empty
        icon="🧭"
        title="This page doesn’t exist"
        body="The link may be old or mistyped. Live shows are on the home page."
        action={
          <Link to="/" className="inline-flex h-11 items-center rounded-xl bg-brand-strong px-5 font-semibold text-white">
            Go to live shows
          </Link>
        }
      />
    </div>
  );
}
