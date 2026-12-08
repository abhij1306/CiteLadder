import { useState } from 'react';

import { projectsApi } from '@/lib/api/projects';
import type { Project } from '@citeladder/contracts';
import { saveBlob } from '@/lib/download';

export function useOverviewDownload(project: Project) {
  const [failed, setFailed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const download = async () => {
    setDownloading(true);
    setFailed(false);
    try {
      const blob = await projectsApi.downloadOverviewReport(project.id, {
        workspaceId: project.workspace_id,
      });
      saveBlob(blob, `citeladder-${project.brand_name || project.name}-overview.pdf`);
    } catch {
      setFailed(true);
    } finally {
      setDownloading(false);
    }
  };
  return { failed, downloading, download: () => void download() };
}
