import React from 'react';
import { Info } from 'lucide-react';
import { Popover } from '@renderer/components/ui/Popover';

export interface FieldNoteProps {
  label: string;
  children: React.ReactNode;
}

export const FieldNote: React.FC<FieldNoteProps> = ({ label, children }) => {
  return (
    <Popover
      side="top"
      align="center"
      ariaLabel={label}
      className="max-w-[300px] text-[length:var(--fs-xs)] leading-[var(--lh-base)] text-[var(--text-secondary)]"
      trigger={
        <button
          type="button"
          aria-label={label}
          title={label}
          className="inline-flex items-center justify-center w-5 h-5 rounded-full text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-[background-color,color] duration-[var(--duration-micro)] shrink-0"
        >
          <Info className="icon-14" aria-hidden="true" />
        </button>
      }
    >
      <div className="space-y-1">{children}</div>
    </Popover>
  );
};
