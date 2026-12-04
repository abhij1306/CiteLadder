import { scopedKeys, type ProjectScope } from './scope';

const webAnalytics = scopedKeys('web-analytics');
export const webAnalyticsKeys = {
  ...webAnalytics,
  report: (scope: ProjectScope, range: string, channel: string) =>
    webAnalytics.read('report', scope, range, channel),
  views: (scope: ProjectScope) => webAnalytics.read('views', scope),
};
