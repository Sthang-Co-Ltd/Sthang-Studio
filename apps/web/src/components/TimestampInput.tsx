import { translate, useI18n } from '../i18n';
import { useEffect, useId, useRef, useState, type CSSProperties, type ChangeEvent, type KeyboardEvent } from 'react';
import { formatTimestamp, normalizeTimestampInput, parseTimestamp, validateTimestamp } from '../timestamp';

export type InvalidTimestampDrafts = Map<string, { valueMs: number; text: string }>;
export interface TimestampInputProps {
  drafts?: InvalidTimestampDrafts;
  captionId?: string;
  valueMs: number;
  label: string;
  minMs?: number;
  maxMs?: number;
  roundingMs?: number;
  disabled?: boolean;
  describedBy?: string;
  onCommit(ms: number): boolean | void;
  onEditingChange?(editing: boolean): void;
  onFocus?(): void;
  className?: string;
}

const wrapperStyle: CSSProperties = {
  display: 'block',
  minWidth: 0,
};

const invalidInputStyle: CSSProperties = {
  outline: '2px solid #c56b6b',
  outlineOffset: 1,
  borderRadius: 4,
};

const errorStyle: CSSProperties = {
  display: 'block',
  marginTop: 5,
  color: '#f0a3a3',
  fontFamily: 'var(--studio-interface-font)',
  fontSize: 12,
  lineHeight: 1.5,
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
};

export function TimestampInput({
  valueMs,
  label,
  minMs,
  maxMs,
  roundingMs = 1,
  drafts, captionId,
  disabled = false,
  describedBy,
  onCommit,
  onEditingChange,
  onFocus,
  className,
}: TimestampInputProps) {
  const { t } = useI18n();
  const saved = captionId ? drafts?.get(captionId) : undefined;
  const [text, setText] = useState(() => saved?.valueMs === valueMs ? saved.text : formatTimestamp(valueMs));
  const [showError, setShowError] = useState(() => saved?.valueMs === valueMs);
  const currentValue = useRef(valueMs);
  const errorId = useId();

  useEffect(() => {
    currentValue.current = valueMs;
    const draft = captionId ? drafts?.get(captionId) : undefined;
    if (draft?.valueMs === valueMs) {
      setText(draft.text);
      setShowError(true);
    } else {
      if (captionId) drafts?.delete(captionId);
      setText(formatTimestamp(valueMs));
      setShowError(false);
    }
  }, [valueMs, captionId, drafts]);

  const validate = (candidate: string) => {
    const bounds = { minMs, maxMs };
    const result = validateTimestamp(normalizeTimestampInput(candidate), bounds);
    if (!result.ok || !Number.isFinite(roundingMs) || roundingMs <= 1) return result;
    return validateTimestamp(formatTimestamp(Math.round(result.valueMs / roundingMs) * roundingMs), bounds);
  };
  const errorCopy = (error: string) => {
    if (error.startsWith('Earliest ') && minMs !== undefined) return t('editor.timestamp.earliest', { time: formatTimestamp(minMs) });
    if (error.startsWith('Latest ') && maxMs !== undefined) return t('editor.timestamp.latest', { time: formatTimestamp(maxMs) });
    return error === translate('en', 'editor.timestamp.format') ? t('editor.timestamp.format')
      : error === translate('en', 'editor.timestamp.otherTime') ? t('editor.timestamp.otherTime')
        : error;
  };
  const checked = showError ? validate(text) : null;
  const error = checked && !checked.ok ? errorCopy(checked.error) : null;
  const commit = (candidate: string) => {
    if (captionId) drafts?.delete(captionId);
    const parsed = parseTimestamp(normalizeTimestampInput(candidate));
    if (parsed !== null && parsed === currentValue.current) {
      setShowError(false);
      setText(formatTimestamp(parsed));
      return false;
    }

    const result = validate(candidate);
    if (!result.ok) {
      if (captionId) drafts?.set(captionId, { valueMs, text: candidate });
      setShowError(true);
      return false;
    }
    if (result.valueMs === currentValue.current) {
      setText(formatTimestamp(result.valueMs));
      setShowError(false);
      return false;
    }

    const accepted = onCommit(result.valueMs);
    if (accepted === false) {
      currentValue.current = valueMs;
      setShowError(false);
      setText(formatTimestamp(valueMs));
      return false;
    }

    currentValue.current = result.valueMs;
    setShowError(false);
    setText(formatTimestamp(result.valueMs));
    return true;
  };

  const change = (event: ChangeEvent<HTMLInputElement>) => {
    const next = event.target.value;
    setText(next);
    if (showError && validate(next).ok) setShowError(false);
  };

  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      commit(event.currentTarget.value);
      return;
    }
    if (event.key === 'Escape') {
      if (captionId) drafts?.delete(captionId);
      event.preventDefault();
      event.stopPropagation();
      setText(formatTimestamp(currentValue.current));
      setShowError(false);
    }
  };

  return <span className={`timestamp-input${className ? ` ${className}` : ''}`} style={wrapperStyle}>
    <input
      aria-label={label}
      aria-invalid={error ? 'true' : undefined}
      aria-describedby={[describedBy, error ? errorId : ''].filter(Boolean).join(' ') || undefined}
      aria-errormessage={error ? errorId : undefined}
      autoComplete="off"
      disabled={disabled}
      inputMode="decimal"
      spellCheck={false}
      style={error ? invalidInputStyle : undefined}
      value={text}
      onClick={(event) => event.stopPropagation()}
      onFocus={() => {
        onFocus?.();
        onEditingChange?.(true);
      }}
      onChange={change}
      onKeyDown={keyDown}
      onBlur={(event) => {
        commit(event.currentTarget.value);
        onEditingChange?.(false);
      }}
    />
    {error && <span id={errorId} role="alert" style={errorStyle}>{error}</span>}
  </span>;
}
