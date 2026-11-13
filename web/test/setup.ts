import { configure } from '@testing-library/react';

// Full-stack tests run the real server in-process; on a loaded machine (CI, parallel suites) a REST call plus
// a socket round trip can take longer than Testing Library's 1 s default. Waits still end as soon as the
// condition holds, so this only changes how long a genuinely failing wait takes to report.
configure({ asyncUtilTimeout: 5000 });

// jsdom gaps used by the app.
if (!window.matchMedia) {
  (window as any).matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
}
(window as any).scrollTo = () => undefined;
Element.prototype.scrollIntoView = function () {};
