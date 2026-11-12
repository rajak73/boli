// jsdom gaps used by the app.
if (!window.matchMedia) {
  (window as any).matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
}
(window as any).scrollTo = () => undefined;
Element.prototype.scrollIntoView = function () {};
