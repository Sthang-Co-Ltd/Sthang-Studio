import { useEffect, useRef, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useI18n } from '../i18n';

export function HomeToolsDisclosure({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (ref.current?.open && event.target instanceof Node && !ref.current.contains(event.target)) ref.current.open = false;
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, []);

  function closeAndFocusTrigger() {
    const disclosure = ref.current;
    if (!disclosure) return;
    disclosure.open = false;
    disclosure.querySelector('summary')?.focus();
  }

  return <details ref={ref} className="home-secondary-tools" onBlur={(event) => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
  }} onKeyDown={(event) => {
    if (event.key === 'Escape' && event.currentTarget.open) {
      event.preventDefault();
      closeAndFocusTrigger();
    }
  }}>
    <summary>{t('editor.tools.title')}<ChevronDown size={14} aria-hidden="true"/></summary>
    <div onClickCapture={(event) => {
      // The destination dialog must capture a visible return target.
      if (event.target instanceof Element && event.target.closest('button')) closeAndFocusTrigger();
    }}>{children}</div>
  </details>;
}
