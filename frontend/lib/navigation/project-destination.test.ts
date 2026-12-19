import { describe, expect, it } from 'vite-plus/test';
import { isAppRoute } from './app-route';
import {
  newProjectDestination,
  projectDestination,
  scopedNavigationDestination,
  workspaceDestination,
} from './project-destination';

const PROJECT_1 = '11111111-1111-4111-8111-111111111111';
const WORKSPACE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('projectDestination', () => {
  it('keeps the destination parameters and drops the workspace', () => {
    const href = projectDestination(
      '/visibility',
      new URLSearchParams({ tab: 'sources', workspace: WORKSPACE }),
      PROJECT_1,
    );
    expect(href).toBe(`/visibility?tab=sources&project=${PROJECT_1}`);
  });
});

describe('workspaceDestination', () => {
  it('names the workspace on a route that has no project to identify itself', () => {
    expect(workspaceDestination('/onboarding', new URLSearchParams({ new: '1' }), WORKSPACE)).toBe(
      `/onboarding?new=1&workspace=${WORKSPACE}`,
    );
  });
});

describe('newProjectDestination', () => {
  it('keeps every additional-project flow in the active workspace', () => {
    expect(newProjectDestination(WORKSPACE)).toBe(`/onboarding?new=1&workspace=${WORKSPACE}`);
  });
});

describe('scopedNavigationDestination', () => {
  it('adds project identity to project routes and workspace identity to shared routes', () => {
    expect(
      scopedNavigationDestination({
        href: '/runs#history',
        scope: 'project',
        projectId: PROJECT_1,
        workspaceId: WORKSPACE,
      }),
    ).toBe(`/runs?project=${PROJECT_1}#history`);
    expect(
      scopedNavigationDestination({
        href: '/settings?tab=providers#credentials',
        scope: 'workspace',
        projectId: PROJECT_1,
        workspaceId: WORKSPACE,
      }),
    ).toBe(`/settings?tab=providers&workspace=${WORKSPACE}#credentials`);
  });

  it('rejects browser-normalized external and scheme destinations', () => {
    for (const href of [
      'javascript:alert(1)',
      'https://example.com',
      '//example.com/path',
      '/\\example.com/path',
      '/\n/example.com/path',
    ]) {
      expect(isAppRoute(href)).toBe(false);
      expect(() =>
        scopedNavigationDestination({
          href,
          scope: 'project',
          projectId: PROJECT_1,
          workspaceId: WORKSPACE,
        }),
      ).toThrow();
    }
    expect(isAppRoute('/runs?tab=history#details')).toBe(true);
  });
});
