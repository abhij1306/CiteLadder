import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { projectKnowledgeMutations, projectKnowledgeQueries } from '@/lib/api/project-knowledge';
import {
  businessDraft,
  mapChanges,
  profileChanges,
  type BusinessDraft,
} from '@/lib/prompts/builder-business';

export function useBusinessDraft({
  projectId,
  workspaceId,
}: Readonly<{ projectId: string; workspaceId: string }>) {
  const scope = { workspaceId, projectId };
  const profileQuery = useQuery(projectKnowledgeQueries.brandProfile(scope));
  const mapQuery = useQuery(projectKnowledgeQueries.businessMap(scope));
  const saved = useMemo(
    () =>
      profileQuery.data && mapQuery.data ? businessDraft(profileQuery.data, mapQuery.data) : null,
    [profileQuery.data, mapQuery.data],
  );
  const [edited, setEdited] = useState<BusinessDraft | null>(null);
  const draft = edited ?? saved;
  const profileUpdate = edited && saved ? profileChanges(edited, saved) : {};
  const mapUpdate = edited && saved ? mapChanges(edited, saved) : null;
  const dirty = Object.keys(profileUpdate).length > 0 || mapUpdate !== null;

  const saveBusiness = useMutation(projectKnowledgeMutations.saveBusiness(scope));
  const save = {
    isPending: saveBusiness.isPending,
    error: saveBusiness.error,
    mutateAsync: () =>
      saveBusiness.mutateAsync(
        { profile: Object.keys(profileUpdate).length ? profileUpdate : null, map: mapUpdate },
        { onSuccess: () => setEdited(null) },
      ),
  };

  const retry = () => {
    if (profileQuery.isError) void profileQuery.refetch();
    if (mapQuery.isError) void mapQuery.refetch();
  };
  return {
    profile: profileQuery.data,
    map: mapQuery.data,
    loading: profileQuery.isPending || mapQuery.isPending,
    loadError: profileQuery.error ?? mapQuery.error,
    retry,
    retrying: profileQuery.isFetching || mapQuery.isFetching,
    draft,
    setDraft: setEdited,
    discard: () => setEdited(null),
    dirty,
    save,
  };
}
export type BusinessDraftState = ReturnType<typeof useBusinessDraft>;
