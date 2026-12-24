import { useMutation } from '@tanstack/react-query';
import { pageSignalSchema, type PageSignal } from '@citeladder/contracts/ai-traffic';
import { useDataSources } from '@/components/integrations/data-sources';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { aiTrafficApi } from '@/lib/api/ai-traffic';
import { optionalStringUrlCodec, useUrlState, type UrlCodec } from '@/lib/navigation/url-state';
import { saveBlob } from '@/lib/download';
import { TRAFFIC_PAGE_SORTS, type TrafficPagesSort } from '@/lib/config/crawl-logs';
import { rangeCodec, verificationCodec } from '@/lib/ai-traffic/use-traffic-data';

const sortCodec: UrlCodec<TrafficPagesSort | null> = {
  parse: (raw) => TRAFFIC_PAGE_SORTS.find((sort) => sort === raw) ?? null,
  serialize: (value) => value,
};
const CLICK_SOURCES = ['gsc'] as const;
const signalCodec: UrlCodec<PageSignal | null> = {
  parse: (raw) => pageSignalSchema.options.find((signal) => signal === raw) ?? null,
  serialize: (value) => value,
};

function useDefaultSort(workspaceId: string, projectId: string) {
  const { loading, error, steps } = useDataSources(workspaceId, projectId, CLICK_SOURCES);
  const step = steps.get('gsc')?.kind;
  const unconnected = !loading && !error && (step === 'connect' || step === 'choose');
  return { sort: unconnected ? 'citations_desc' : 'clicks_desc', known: !loading } as const;
}

export function usePageExplorer() {
  const { workspaceId, projectId } = useProjectScope();
  const [range, setRange] = useUrlState('range', rangeCodec),
    [verification, setVerification] = useUrlState('verification', verificationCodec);
  const [signal, setSignal] = useUrlState('signal', signalCodec),
    [folder, setFolder] = useUrlState('folder', optionalStringUrlCodec);
  const [resource, setResource] = useUrlState('resource', optionalStringUrlCodec),
    [pattern, setPattern] = useUrlState('pattern', optionalStringUrlCodec);
  const [chosenSort, setSort] = useUrlState('sort', sortCodec);
  const defaultSort = useDefaultSort(workspaceId, projectId);
  const sort = chosenSort ?? defaultSort.sort;
  const filters = {
    range,
    verification: verification === 'default' ? undefined : verification,
    signal: signal ?? undefined,
    folder: folder || undefined,
    resource_class: resource || undefined,
    pattern,
    sort,
  };
  const narrowed = [filters.verification, signal, folder, resource, pattern].some(Boolean);
  const clear = () => {
    setVerification('default');
    setSignal(null, 'replace');
    setFolder(null, 'replace');
    setResource(null, 'replace');
    setPattern(null, 'replace');
  };
  const exporting = useMutation({
    mutationFn: async () =>
      saveBlob(
        await aiTrafficApi.export({ projectId, view: 'pages', filters }, { workspaceId }),
        'page-explorer.csv',
      ),
  });
  return {
    workspaceId,
    projectId,
    filters,
    ready: chosenSort !== null || defaultSort.known,
    exporting,
    clear: narrowed ? clear : null,
    selection: {
      range,
      setRange,
      verification,
      setVerification,
      signal,
      setSignal,
      folder,
      setFolder,
      resource,
      setResource,
      pattern,
      setPattern,
      sort,
      setSort,
    },
  };
}
