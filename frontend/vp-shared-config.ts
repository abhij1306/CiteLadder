import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import type { OxlintConfig } from 'vite-plus/lint';
import type { OxfmtConfig } from 'vite-plus/fmt';

const apiTypeAssertionBaseline = [
  'services/api/src/agent/skills.ts',
  'services/api/src/agent/tool-adapters.ts',
  'services/api/src/analysis/aggregate.ts',
  'services/api/src/analysis/position.ts',
  'services/api/src/audits/costs.ts',
  'services/api/src/audits/execution-context.ts',
  'services/api/src/audits/freeze.ts',
  'services/api/src/audits/frozen-configuration.ts',
  'services/api/src/cli/dataforseo-locations.ts',
  'services/api/src/commands/permission.ts',
  'services/api/src/commerce/import.ts',
  'services/api/src/commerce/shelf-parsing.ts',
  'services/api/src/config/abuse.ts',
  'services/api/src/config/audits.ts',
  'services/api/src/config/connected-data.ts',
  'services/api/src/crawl-logs/ingest.ts',
  'services/api/src/db/operator-transaction.ts',
  'services/api/src/db/timestamps.ts',
  'services/api/src/db/workspace-scope.ts',
  'services/api/src/documents/pdf-brand.ts',
  'services/api/src/errors.ts',
  'services/api/src/http/body.ts',
  'services/api/src/http/params.ts',
  'services/api/src/http/table-export.ts',
  'services/api/src/integrations/oauth.ts',
  'services/api/src/integrations/sync.ts',
  'services/api/src/integrations/tokens.ts',
  'services/api/src/mcp/retrieval.ts',
  'services/api/src/models/anthropic.ts',
  'services/api/src/models/metering.ts',
  'services/api/src/openapi/document.ts',
  'services/api/src/opportunities/action-tree.ts',
  'services/api/src/opportunities/checks/read-context.ts',
  'services/api/src/opportunities/refresh-evidence.ts',
  'services/api/src/opportunities/refresh-hits.ts',
  'services/api/src/projects/brand-profile.ts',
  'services/api/src/projects/discovery-inputs.ts',
  'services/api/src/projects/inputs.ts',
  'services/api/src/prompts/generation-drafts.ts',
  'services/api/src/providers/connections.ts',
  'services/api/src/providers/probes.ts',
  'services/api/src/providers/states.ts',
  'services/api/src/public-api/example.ts',
  'services/api/src/queue/task-queue.ts',
  'services/api/src/referrals/events.ts',
  'services/api/src/referrals/snapshot.ts',
  'services/api/src/routes/define.ts',
  'services/api/src/routes/integrations.ts',
  'services/api/src/routes/providers.ts',
  'services/api/src/routes/site-health.ts',
  'services/api/src/safe-fetch.ts',
  'services/api/src/search-intelligence/requests.ts',
  'services/api/src/site-health/analysis/off-thread.ts',
  'services/api/src/site-health/analysis/questions.ts',
  'services/api/src/site-health/analysis/regions.ts',
  'services/api/src/site-health/analysis/structured-data.ts',
  'services/api/src/site-health/archetypes.ts',
  'services/api/src/site-health/change-compare.ts',
  'services/api/src/site-health/frontier.ts',
  'services/api/src/site-health/internal-link-publish.ts',
  'services/api/src/site-health/reads/content-handoff.ts',
  'services/api/src/site-health/reads/pages.ts',
  'services/api/src/site-health/reads/projections.ts',
  'services/api/src/site-health/selection.ts',
  'services/api/src/site-health/url-admission.ts',
  'services/api/src/source-pages/assessment.ts',
  'services/api/src/traffic/performance.ts',
  'services/api/src/visibility/dashboard.ts',
  'services/api/src/visibility/surface.ts',
  'services/api/src/web-evidence/acquisition.ts',
  'services/api/src/workers/integration-dispatcher.ts',
  'services/api/src/workers/integration-worker.ts',
];

const maxParamsBaseline = Object.keys(
  createRequire(import.meta.url)('./scripts/max-params-baseline.json'),
);
const PARAMETER_SOURCES = ['apps', 'components', 'lib', 'packages', 'services'].map(
  (root) => `${root}/**/*.{ts,tsx}`,
);

const ICONS_IMPORT = { name: '@tabler/icons-react', message: 'Import glyphs from @/lib/icons.' };
const SEARCH_PARAMS_IMPORT = {
  name: 'react-router-dom',
  importNames: ['useSearchParams'],
  message: 'Read and write URL params through useUrlParam in @/lib/navigation/url-params.',
};
const FETCH_MESSAGE = 'Call the API through @/lib/api/client or @/lib/sse/use-event-stream.';
const BROWSER_FILES = [
  'components/**',
  'lib/**',
  'apps/*/src/**',
  'packages/*/src/**',
  'packages/*/*.{ts,tsx}',
];
const CONSOLE_FILES = [
  '**/services/api/src/cli/**',
  '**/services/api/scripts/**',
  '**/scripts/**',
  '**/*.config.{ts,mts,mjs,js}',
  '**/public/templates/**',
];
const TEST_FILES = ['**/*.{test,spec}.{ts,tsx}', 'test/**', 'e2e/**', '**/test/**'];
const RADIX_IMPORT = {
  group: ['@radix-ui/*'],
  message: 'Feature code uses the primitives in components/ui instead of importing Radix.',
};
const DESIGN_CANARY = 'scripts/design-lint/canary/**';
const DESIGN_SOURCES = [
  'components/**',
  'apps/*/src/**',
  'lib/**',
  'packages/mcp-app/src/**',
  DESIGN_CANARY,
];
const DESIGN_SCRIPTS = DESIGN_SOURCES.map((glob) => `${glob}/*.{ts,tsx}`);
type LintRules = NonNullable<OxlintConfig['rules']>;
const DESIGN_RULES = {
  'shadcn/no-raw-colors': 'error',
  'shadcn/no-arbitrary-values': ['error', { scanAllStrings: true }],
  'shadcn/no-inline-styles': 'error',
  'shadcn/no-unknown-classes': 'error',
  'shadcn/require-static-classes': 'error',
  'shadcn/no-restyle': ['error', { allow: ['layout'] }],
  'design/reset-survivor': 'error',
  'design/colour-literal': 'error',
  'design/monochrome-colour': 'error',
  'design/arbitrary-breakpoint': 'error',
  'design/static-class': 'error',
} satisfies LintRules;
const SCREEN_RULES = {
  'design/plain-element': 'error',
  'design/surface-variant': 'error',
  'design/raw-media': 'error',
} satisfies LintRules;
const PRIMITIVE_RULES = { 'design/role-pair': 'error' } satisfies LintRules;
const WEBSITE_SOURCES = ['components/marketing/**', 'apps/marketing/**', 'apps/docs/**'];
const offRules = (rules: LintRules): LintRules =>
  Object.fromEntries(Object.keys(rules).map((rule) => [rule, 'off']));

export const lintConfig: OxlintConfig = {
  plugins: ['typescript'],
  jsPlugins: [
    createRequire(import.meta.url).resolve('@shadcn/lint'),
    fileURLToPath(new URL('./scripts/design-lint/plugin.mjs', import.meta.url)),
  ],
  settings: {
    shadcn: {
      ui: '@/components/ui',
      note: 'Design values come from role tokens; a new look adds a role token (docs/design.md#design-values).',
    },
  },
  options: {
    denyWarnings: true,
    reportUnusedDisableDirectives: 'error',
  },
  categories: {
    correctness: 'error',
  },
  env: {
    builtin: true,
    browser: true,
    node: true,
  },
  ignorePatterns: [
    '**/out/**',
    '**/build/**',
    '**/dist/**',
    '**/node_modules/**',
    '**/coverage/**',
    '**/playwright-report/**',
    '**/test-results/**',
    '**/services/*/src/generated/**',
    '**/packages/*/src/generated/**',
    DESIGN_CANARY,
  ],
  rules: {
    'no-array-constructor': 'error',
    'no-console': 'error',
    'no-nested-ternary': 'error',
    'no-unused-expressions': 'warn',
    'no-unused-vars': [
      'error',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
        ignoreRestSiblings: true,
      },
    ],
    eqeqeq: ['error', 'always', { null: 'ignore' }],
    'no-promise-executor-return': 'error',
    'no-constant-binary-expression': 'error',
    'no-unsafe-optional-chaining': 'error',
    'typescript/ban-ts-comment': 'error',
    'typescript/no-duplicate-enum-values': 'error',
    'typescript/no-empty-object-type': 'error',
    'typescript/no-explicit-any': 'error',
    'typescript/no-extra-non-null-assertion': 'error',
    'typescript/no-misused-new': 'error',
    'typescript/no-namespace': 'error',
    'typescript/no-non-null-asserted-optional-chain': 'error',
    'typescript/no-require-imports': 'error',
    'typescript/no-this-alias': 'error',
    'typescript/no-unnecessary-type-constraint': 'error',
    'typescript/no-unsafe-declaration-merging': 'error',
    'typescript/no-unsafe-function-type': 'error',
    'typescript/no-wrapper-object-types': 'error',
    'typescript/prefer-as-const': 'error',
    'typescript/prefer-namespace-keyword': 'error',
    'typescript/triple-slash-reference': 'error',
    'no-restricted-imports': [
      'error',
      { paths: [ICONS_IMPORT, SEARCH_PARAMS_IMPORT], patterns: [RADIX_IMPORT] },
    ],
  },
  overrides: [
    {
      files: ['**/lib/icons.ts', '**/lib/icons-shell.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          { paths: [SEARCH_PARAMS_IMPORT], patterns: [RADIX_IMPORT] },
        ],
      },
    },
    {
      files: ['**/lib/navigation/**'],
      rules: {
        'no-restricted-imports': ['error', { paths: [ICONS_IMPORT], patterns: [RADIX_IMPORT] }],
      },
    },
    {
      files: ['components/ui/**'],
      rules: {
        'no-restricted-imports': ['error', { paths: [ICONS_IMPORT, SEARCH_PARAMS_IMPORT] }],
      },
    },
    {
      files: BROWSER_FILES,
      rules: {
        'no-restricted-globals': ['error', { name: 'fetch', message: FETCH_MESSAGE }],
        'no-restricted-properties': [
          'error',
          { object: 'window', property: 'fetch', message: FETCH_MESSAGE },
          { object: 'globalThis', property: 'fetch', message: FETCH_MESSAGE },
          { object: 'self', property: 'fetch', message: FETCH_MESSAGE },
        ],
        'typescript/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
      },
    },
    {
      files: ['**/lib/api/client.ts', '**/lib/sse/use-event-stream.ts', '**/lib/client-errors.ts'],
      rules: { 'no-restricted-globals': 'off', 'no-restricted-properties': 'off' },
    },
    {
      files: ['**/lib/api/client.ts', '**/components/ui/select.tsx', '**/components/ui/tabs.tsx'],
      rules: { 'typescript/consistent-type-assertions': 'off' },
    },
    {
      files: [...CONSOLE_FILES, ...TEST_FILES],
      rules: { 'no-console': 'off' },
    },
    {
      files: TEST_FILES,
      rules: {
        'no-restricted-globals': 'off',
        'no-restricted-properties': 'off',
        'typescript/consistent-type-assertions': 'off',
      },
    },
    {
      files: ['services/api/src/**/*.ts'],
      rules: { 'typescript/consistent-type-assertions': ['error', { assertionStyle: 'never' }] },
    },
    {
      files: apiTypeAssertionBaseline,
      rules: { 'typescript/consistent-type-assertions': 'off' },
    },
    { files: PARAMETER_SOURCES, rules: { 'max-params': ['error', { max: 3 }] } },
    {
      files: [...TEST_FILES, '**/e2e/**', '**/*.d.ts', ...maxParamsBaseline],
      rules: { 'max-params': 'off' },
    },
    {
      files: ['**/*.{js,jsx,mjs,ts,tsx,mts,cts}'],
      rules: {
        'react/display-name': 'error',
        'react/jsx-key': 'error',
        'react/jsx-no-comment-textnodes': 'error',
        'react/jsx-no-duplicate-props': 'error',
        'react/jsx-no-target-blank': 'off',
        'react/jsx-no-undef': 'error',
        'react/no-children-prop': 'error',
        'react/no-danger-with-children': 'error',
        'react/no-direct-mutation-state': 'error',
        'react/no-find-dom-node': 'error',
        'react/no-is-mounted': 'error',
        'react/no-render-return-value': 'error',
        'react/no-string-refs': 'error',
        'react/no-unescaped-entities': 'error',
        'react/no-unknown-property': 'off',
        'react/no-unsafe': 'off',
        'react/react-in-jsx-scope': 'off',
        'import/no-anonymous-default-export': 'warn',
        'jsx-a11y/alt-text': ['warn', { elements: ['img'], img: ['Image'] }],
        'jsx-a11y/aria-props': 'warn',
        'jsx-a11y/aria-proptypes': 'warn',
        'jsx-a11y/aria-unsupported-elements': 'warn',
        'jsx-a11y/role-has-required-aria-props': 'warn',
        'jsx-a11y/role-supports-aria-props': 'warn',
        'react/rules-of-hooks': 'error',
        'react/exhaustive-deps': 'warn',
        'react/static-components': 'error',
        'react/use-memo': 'error',
        'react/preserve-manual-memoization': 'error',
        'react/incompatible-library': 'warn',
        'react/immutability': 'error',
        'react/globals': 'error',
        'react/refs': 'error',
        'react/set-state-in-effect': 'error',
        'react/error-boundaries': 'error',
        'react/purity': 'error',
        'react/set-state-in-render': 'error',
        'react/unsupported-syntax': 'warn',
      },
      plugins: ['react', 'import', 'jsx-a11y'],
      env: {
        node: true,
      },
    },
    { files: DESIGN_SCRIPTS, rules: { ...DESIGN_RULES, ...SCREEN_RULES } },
    {
      files: ['components/ui/**'],
      rules: { ...offRules(SCREEN_RULES), 'shadcn/no-arbitrary-values': 'off' },
    },
    { files: ['components/ui/**', DESIGN_CANARY], rules: PRIMITIVE_RULES },
    { files: WEBSITE_SOURCES, rules: { 'design/raw-media': 'off' } },
    {
      files: DESIGN_SOURCES.map((glob) => `${glob}/*.astro`),
      rules: { 'design/astro-class': 'error' },
    },
    {
      files: TEST_FILES,
      rules: offRules({ ...DESIGN_RULES, ...SCREEN_RULES, ...PRIMITIVE_RULES }),
    },
    {
      files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
      rules: {
        'constructor-super': 'off',
        'getter-return': 'off',
        'no-class-assign': 'off',
        'no-const-assign': 'off',
        'no-dupe-class-members': 'off',
        'no-dupe-keys': 'off',
        'no-func-assign': 'off',
        'no-import-assign': 'off',
        'no-new-native-nonconstructor': 'off',
        'no-obj-calls': 'off',
        'no-redeclare': 'off',
        'no-setter-return': 'off',
        'no-this-before-super': 'off',
        'no-unreachable': 'off',
        'no-unsafe-negation': 'off',
        'no-var': 'error',
        'no-with': 'off',
        'prefer-const': 'error',
        'prefer-rest-params': 'error',
        'prefer-spread': 'error',
      },
    },
  ],
};

export const fmtConfig: OxfmtConfig = {
  printWidth: 100,
  singleQuote: true,
  sortPackageJson: false,
  sortTailwindcss: {},
  ignorePatterns: [
    '**/node_modules/**',
    '**/coverage/**',
    '**/playwright-report/**',
    '**/test-results/**',
    '**/pnpm-lock.yaml',
    '**/services/*/src/generated/**',
    '**/packages/*/src/generated/**',
  ],
};
