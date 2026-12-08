import { LaunchAuditButton } from '@/components/runs/launch-audit-button';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { MastheadPrimary } from '@/components/ui/masthead-actions';
import type { Project } from '@citeladder/contracts';
import { Download } from '@/lib/icons';

import { ProjectControls } from './dashboard-controls';

export function DashboardActions({
  activeProject,
  onEditProject,
  downloading,
  onDownload,
  launch = true,
}: Readonly<{
  activeProject: Project;
  onEditProject?: (project: Project) => void;
  downloading: boolean;
  onDownload: () => void;
  launch?: boolean;
}>) {
  return (
    <>
      <ProjectControls activeProject={activeProject} onEditProject={onEditProject} />
      <PdfButton downloading={downloading} onDownload={onDownload} />
      {launch ? (
        <MastheadPrimary>
          <LaunchAuditButton />
        </MastheadPrimary>
      ) : null}
    </>
  );
}

function PdfButton({
  downloading,
  onDownload,
}: Readonly<{ downloading: boolean; onDownload: () => void }>) {
  return (
    <Button
      variant="secondary"
      onClick={onDownload}
      pending={downloading}
      pendingLabel="Preparing…"
    >
      <Icon icon={Download} />
      Export PDF
    </Button>
  );
}
