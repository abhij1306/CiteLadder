import { useRef, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Upload } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

export function FilePicker({
  label,
  accept,
  fileName,
  onSelect,
  action,
}: Readonly<{
  label: string;
  accept: string;
  fileName: string | null;
  onSelect: (file: File | undefined) => void;
  action?: ReactNode;
}>) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className="grid gap-2">
      <span className={textRoleClass('description')}>{label}</span>
      <div className="flex flex-wrap items-center gap-3">
        <input
          ref={ref}
          type="file"
          accept={accept}
          aria-label={label}
          tabIndex={-1}
          className="sr-only"
          onChange={(event) => {
            onSelect(event.currentTarget.files?.[0]);
            event.currentTarget.value = '';
          }}
        />
        <Button variant="secondary" box="fixed" onClick={() => ref.current?.click()}>
          <Icon icon={Upload} />
          {fileName ? 'Replace file' : 'Choose file'}
        </Button>
        <span
          className={cn('text-body min-w-0 flex-1 truncate', fileName ? 'text-ink' : 'text-ink-2')}
          title={fileName ?? undefined}
        >
          {fileName ?? 'No file chosen'}
        </span>
        {action}
      </div>
    </div>
  );
}
