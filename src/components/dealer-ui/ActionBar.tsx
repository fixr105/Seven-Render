import React from 'react';
import { Loader2 } from 'lucide-react';

const focus =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dealer-navy';

type ActionBarProps = {
  onBack: () => void;
  backDisabled?: boolean;
  onSave: () => void;
  saveDisabled?: boolean;
  onPrimary: () => void;
  primaryLabel: string;
  primaryDisabled?: boolean;
  primaryBusy?: boolean;
  primaryTestId?: string;
  disabledReason?: string | null;
  hideBack?: boolean;
  hideSave?: boolean;
  /** Draw attention to Save draft (pulsing ring) and explain why, e.g. "Save a draft to enable Video KYC". */
  saveHighlight?: boolean;
  saveHint?: string | null;
};

export const ActionBar: React.FC<ActionBarProps> = ({
  onBack,
  backDisabled = false,
  onSave,
  saveDisabled = false,
  onPrimary,
  primaryLabel,
  primaryDisabled = false,
  primaryBusy = false,
  primaryTestId,
  disabledReason,
  hideBack = false,
  hideSave = false,
  saveHighlight = false,
  saveHint = null,
}) => {
  return (
    <div className="sticky bottom-0 z-30 border-t border-dealer-border bg-dealer-surface">
      <div className="flex w-full flex-col gap-2 px-0 py-3">
        {primaryDisabled && disabledReason ? (
          <p className="text-[13px] leading-[18px] text-dealer-text-quiet">{disabledReason}</p>
        ) : null}
        {saveHighlight && saveHint ? (
          <p className="text-[13px] leading-[18px] font-medium text-dealer-navy" data-testid="save-draft-hint">{saveHint}</p>
        ) : null}
        <div className="flex items-center justify-between gap-3">
          {hideBack ? (
            <span />
          ) : (
            <button
              type="button"
              onClick={onBack}
              disabled={backDisabled}
              className={`inline-flex h-11 min-w-11 items-center justify-center rounded-lg border border-dealer-navy bg-dealer-surface px-4 text-sm font-medium text-dealer-navy disabled:cursor-not-allowed disabled:opacity-50 ${focus}`}
            >
              Back
            </button>
          )}
          <div className="flex items-center gap-2">
            {hideSave ? null : (
              <span className="relative inline-flex">
                {saveHighlight && !saveDisabled ? (
                  <span
                    aria-hidden
                    data-testid="save-draft-pulse"
                    className="pointer-events-none absolute inset-0 animate-ping rounded-lg border-2 border-dealer-navy opacity-60"
                  />
                ) : null}
                <button
                  type="button"
                  onClick={onSave}
                  disabled={saveDisabled}
                  data-testid="save-draft-button"
                  className={`relative inline-flex h-11 min-w-11 items-center justify-center rounded-lg px-3 text-sm font-medium text-dealer-navy disabled:cursor-not-allowed disabled:opacity-50 ${saveHighlight && !saveDisabled ? 'border border-dealer-navy bg-dealer-surface shadow-[0_0_0_4px_rgba(8,11,83,0.12)]' : ''} ${focus}`}
                >
                  Save draft
                </button>
              </span>
            )}
            <button
              type="button"
              onClick={onPrimary}
              disabled={primaryDisabled || primaryBusy}
              data-testid={primaryTestId}
              className={`inline-flex h-11 min-w-[8.5rem] items-center justify-center gap-2 rounded-lg bg-dealer-navy px-4 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50 ${focus}`}
            >
              {primaryBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {primaryLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
