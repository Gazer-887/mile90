import React from 'react';

export interface HtmlPreviewViewProps {
  filePath: string;
  content: string;
  onOpenInBrowser?: (filePath: string) => void;
}

export const HtmlPreviewView: React.FC<HtmlPreviewViewProps> = ({
  filePath,
  content,
}) => {
  const name = filePath.split(/[\\/]/u).pop() || filePath;

  return (
    <div className="h-full w-full min-h-0 min-w-0 bg-[var(--bg-island)] overflow-hidden">
      <iframe
        sandbox=""
        srcDoc={content}
        title={name}
        className="block w-full h-full border-0 bg-[var(--bg-island)]"
      />
    </div>
  );
};
