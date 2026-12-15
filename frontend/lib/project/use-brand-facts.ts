import { useQuery } from '@tanstack/react-query';

import { projectKnowledgeQueries } from '@/lib/api/project-knowledge';
import { useProjectScope } from '@/lib/project/active-project-scope';

export function useBrandFacts() {
  return useQuery(projectKnowledgeQueries.brandFacts(useProjectScope()));
}
