// Renders a sheet opened from inside another sheet at the document root. The open sheet's panel is
// transformed (slide-up animation), which would otherwise trap a nested `position: fixed` overlay
// inside it.
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

export function Portal({ children }: { children: ReactNode }) {
  return typeof document === 'undefined' ? null : createPortal(children, document.body);
}
