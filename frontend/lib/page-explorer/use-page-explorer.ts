import { useMutation } from '@tanstack/react-query';
import { pageSignalSchema, type PageSignal } from '@citeladder/contracts/ai-traffic';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { aiTrafficApi } from '@/lib/api/ai-traffic';
import {
  optionalStringUrlCodec,
  stringUrlCodec,
  useUrlState,
  type UrlCodec,
} from '@/lib/navigation/url-state';
import { saveBlob } from '@/lib/download';
import { TRAFFIC_PAGE_SORTS, type TrafficPagesSort } from '@/lib/config/crawl-logs';
import { rangeCodec, verificationCodec } from '@/lib/ai-traffic/use-traffic-data';

const sortCodec = stringUrlCodec<TrafficPagesSort>(TRAFFIC_PAGE_SORTS, 'clicks_desc');
const signalCodec: UrlCodec<PageSignal | null> = {
  parse: (raw) => pageSignalSchema.options.find((signal) => signal === raw) ?? null,
  serialize: (value) => value,
};

export function usePageExplorer() {
  const { workspaceId, projectId } = useProjectScope();
  const [range, setRange] = useUrlState('range', rangeCodec),
    [verification, setVerification] = useUrlState('verification', verificationCodec);
  const [signal, setSignal] = useUrlState('signal', signalCodec),
    [folder, setFolder] = useUrlState('folder', optionalStringUrlCodec);
  const [resource, setResource] = useUrlState('resource', optionalStringUrlCodec),
    [pattern, setPattern] = useUrlState('pattern', optionalStringUrlCodec);
  const [sort, setSort] = useUrlState('sort', sortCodec);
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
