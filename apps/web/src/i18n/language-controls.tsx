import { useId, useLayoutEffect, useRef } from 'react';
import { languageNames, switchPrompt } from './bilingual';
import { useI18n, type Locale } from './index';
import './language-controls.css';

interface LanguageControlsProps {
  saving: boolean;
  onChange(locale: Locale): void;
}

export function InterfaceLanguageSwitch({ saving, onChange, ready = true }: LanguageControlsProps & { ready?: boolean }) {
  const { locale, t } = useI18n();
  return <div className="interface-language-switch" role="group" aria-label={t('common.language')}>
    {(['en', 'km'] as const).map((choice) => <button
      key={choice} type="button" lang={choice} aria-pressed={locale === choice}
      aria-busy={saving || undefined} aria-disabled={saving || undefined} disabled={!ready}
      onClick={() => onChange(choice)}
    >{languageNames[choice]}</button>)}
  </div>;
}

export function InterfaceLanguageField(props: LanguageControlsProps) {
  const { t } = useI18n();
  return <div className="interface-language-field">
    <strong>{t('common.interfaceLanguage')}</strong>
    <InterfaceLanguageSwitch {...props}/>
  </div>;
}

export function InterfaceLanguagePrompt({ saving, onChange }: LanguageControlsProps) {
  const id = useId();
  const prompt = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = prompt.current;
    return () => {
      // A confirmed choice removes this prompt. Only hand off focus if the user
      // hasn't moved on to another control, dialog or project in the meantime.
      if (!element?.contains(document.activeElement)) return;
      const home = element.closest('main');
      requestAnimationFrame(() => {
        if (home?.isConnected && document.activeElement === document.body) {
          home.querySelector<HTMLButtonElement>('.home-tools .interface-language-switch [aria-pressed="true"]')?.focus({ preventScroll: true });
        }
      });
    };
  }, []);
  return <div className="interface-language-prompt" ref={prompt} role="group" aria-labelledby={id}>
    <p id={id}><span lang="km">{switchPrompt.questionKm}</span> <span lang="en">{switchPrompt.questionEn}</span></p>
    <div>
      <button type="button" lang="km" aria-busy={saving || undefined} aria-disabled={saving || undefined} onClick={() => onChange('km')}><span lang="km">{switchPrompt.chooseKm}</span></button>
      <button type="button" lang="en" aria-busy={saving || undefined} aria-disabled={saving || undefined} onClick={() => onChange('en')}>{switchPrompt.chooseEn}</button>
    </div>
  </div>;
}
